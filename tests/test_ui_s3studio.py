"""Tests for S3 Browser (aihubui/s3studio.py + server.py /api/s3/* routes).

Uses a real in-process S3-compatible HTTP server (ThreadingHTTPServer) supporting:
ListBuckets, Create/DeleteBucket, ListObjectsV2 (delimiter, prefix, pagination, url encoding),
HeadObject, GetObject (+ Range), PutObject, CopyObject (+ metadata REPLACE), DeleteObject,
Batch DeleteObjects (?delete), and Multipart Uploads (?uploads / partNumber / uploadId)."""
import http.client
import io
import json
import os
import sys
import tempfile
import threading
import time
import unittest
import xml.etree.ElementTree as ET
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote, quote_plus, unquote, urlsplit

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
UI = os.path.join(ROOT, "aihub", "builtin_packages", "aihub-ui", "ui")
if UI not in sys.path:
    sys.path.insert(0, UI)

import server as S  # noqa: E402
from aihubui import s3studio, secretbox, store  # noqa: E402


class FakeS3State:
    def __init__(self):
        self.lock = threading.Lock()
        self.buckets = {}         # name -> {key: {"data": bytes, "ct": str, "meta": dict, "mtime": float, "etag": str}}
        self.uploads = {}         # upload_id -> {"bucket": b, "key": k, "ct": str, "parts": {num: bytes}}
        self.deny_list_buckets = False
        self.req_count = 0
        self.new_conns = 0
        self.last_auth = ""


def _make_s3_handler(state):
    class FakeS3Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt, *a):
            pass

        def setup(self):
            with state.lock:
                state.new_conns += 1
            super().setup()

        def _send(self, code, body=b"", ctype="application/xml", headers=None):
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "keep-alive")
            for k, v in (headers or {}).items():
                self.send_header(k, v)
            self.end_headers()
            if self.command != "HEAD" and body:
                self.wfile.write(body)

        def _err(self, code, err_code, msg):
            xml = ("<Error><Code>%s</Code><Message>%s</Message></Error>" % (err_code, msg)).encode("utf-8")
            self._send(code, xml)

        def _parse(self):
            with state.lock:
                state.req_count += 1
                state.last_auth = self.headers.get("Authorization", "")
            u = urlsplit(self.path)
            qs = {k: v[0] for k, v in parse_qs(u.query, keep_blank_values=True).items()}
            parts = [unquote(p) for p in u.path.lstrip("/").split("/", 1) if p != ""]
            bucket = parts[0] if len(parts) >= 1 else ""
            key = parts[1] if len(parts) >= 2 else ""
            n = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(n) if n > 0 else b""
            return bucket, key, qs, body

        def do_HEAD(self):
            bucket, key, _, _ = self._parse()
            with state.lock:
                if bucket not in state.buckets:
                    return self._send(404)
                if not key:
                    return self._send(200)
                obj = state.buckets[bucket].get(key)
                if not obj:
                    return self._send(404)
                hdrs = {
                    "Content-Length": str(len(obj["data"])),
                    "ETag": '"%s"' % obj["etag"],
                    "Last-Modified": "Wed, 02 Dec 2026 12:00:00 GMT",
                    "x-amz-storage-class": "STANDARD",
                }
                for mk, mv in obj["meta"].items():
                    hdrs["x-amz-meta-" + mk] = mv
                self._send(200, b"", obj["ct"], hdrs)

        def do_GET(self):
            bucket, key, qs, _ = self._parse()
            with state.lock:
                if not bucket:
                    if state.deny_list_buckets:
                        return self._err(403, "AccessDenied", "ListBuckets denied")
                    bs = "".join(
                        "<Bucket><Name>%s</Name><CreationDate>2026-12-01T00:00:00Z</CreationDate></Bucket>" % b
                        for b in sorted(state.buckets)
                    )
                    xml = ('<ListAllMyBucketsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Buckets>%s</Buckets></ListAllMyBucketsResult>' % bs).encode("utf-8")
                    return self._send(200, xml)

                if bucket not in state.buckets:
                    return self._err(404, "NoSuchBucket", "No such bucket")

                if not key and qs.get("list-type") == "2":
                    prefix = qs.get("prefix", "")
                    delim = qs.get("delimiter", "")
                    max_keys = int(qs.get("max-keys", "1000"))
                    url_enc = qs.get("encoding-type") == "url"
                    tok = int(qs.get("continuation-token", "0") or "0")
                    enc = (lambda s: quote_plus(s, safe="/-_.~")) if url_enc else (lambda s: s)

                    entries = []
                    seen_dirs = set()
                    for k in sorted(state.buckets[bucket]):
                        if prefix and not k.startswith(prefix):
                            continue
                        rest = k[len(prefix):]
                        if delim and delim in rest:
                            d = prefix + rest.split(delim, 1)[0] + delim
                            if d not in seen_dirs:
                                seen_dirs.add(d)
                                entries.append(("dir", d, None))
                        else:
                            entries.append(("obj", k, state.buckets[bucket][k]))

                    page = entries[tok:tok + max_keys]
                    trunc = (tok + max_keys) < len(entries)
                    nxt = str(tok + max_keys) if trunc else ""
                    parts = ['<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">']
                    parts.append("<Name>%s</Name>" % bucket)
                    if url_enc:
                        parts.append("<EncodingType>url</EncodingType>")
                    parts.append("<IsTruncated>%s</IsTruncated>" % ("true" if trunc else "false"))
                    if nxt:
                        parts.append("<NextContinuationToken>%s</NextContinuationToken>" % nxt)
                    for kind, k, obj in page:
                        if kind == "dir":
                            parts.append("<CommonPrefixes><Prefix>%s</Prefix></CommonPrefixes>" % enc(k))
                        else:
                            parts.append(
                                "<Contents><Key>%s</Key><Size>%d</Size><LastModified>2026-12-02T12:00:00Z</LastModified>"
                                '<ETag>"%s"</ETag><StorageClass>STANDARD</StorageClass></Contents>'
                                % (enc(k), len(obj["data"]), obj["etag"])
                            )
                    parts.append("</ListBucketResult>")
                    return self._send(200, "".join(parts).encode("utf-8"))

                obj = state.buckets[bucket].get(key)
                if not obj:
                    return self._err(404, "NoSuchKey", "Not found")
                data = obj["data"]
                hdrs = {
                    "ETag": '"%s"' % obj["etag"],
                    "Last-Modified": "Wed, 02 Dec 2026 12:00:00 GMT",
                    "Accept-Ranges": "bytes",
                }
                for mk, mv in obj["meta"].items():
                    hdrs["x-amz-meta-" + mk] = mv
                rng = self.headers.get("Range")
                if rng and rng.startswith("bytes="):
                    if not data:
                        return self._send(416, b"")
                    s_part, _, e_part = rng[6:].partition("-")
                    start = int(s_part or 0)
                    end = min(len(data) - 1, int(e_part) if e_part else len(data) - 1)
                    if start >= len(data):
                        return self._send(416, b"")
                    sliced = data[start:end + 1]
                    hdrs["Content-Range"] = "bytes %d-%d/%d" % (start, end, len(data))
                    return self._send(206, sliced, obj["ct"], hdrs)
                return self._send(200, data, obj["ct"], hdrs)

        def do_PUT(self):
            bucket, key, qs, body = self._parse()
            with state.lock:
                if not key:
                    state.buckets.setdefault(bucket, {})
                    return self._send(200, b"")
                if bucket not in state.buckets:
                    return self._err(404, "NoSuchBucket", "No such bucket")

                # Multipart UploadPart
                if "uploadId" in qs and "partNumber" in qs:
                    up = state.uploads.get(qs["uploadId"])
                    if not up:
                        return self._err(404, "NoSuchUpload", "No upload")
                    pnum = int(qs["partNumber"])
                    up["parts"][pnum] = body
                    etag = "p%d-%d" % (pnum, len(body))
                    return self._send(200, b"", "application/xml", {"ETag": '"%s"' % etag})

                # Server-side CopyObject
                csrc = self.headers.get("x-amz-copy-source")
                if csrc:
                    src_clean = unquote(csrc).lstrip("/")
                    sb, _, sk = src_clean.partition("/")
                    sobj = state.buckets.get(sb, {}).get(sk)
                    if not sobj:
                        return self._err(404, "NoSuchKey", "Copy source missing")
                    if self.headers.get("x-amz-metadata-directive") == "REPLACE":
                        ct = self.headers.get("Content-Type") or sobj["ct"]
                        meta = {k[11:].lower(): v for k, v in self.headers.items() if k.lower().startswith("x-amz-meta-")}
                    else:
                        ct = sobj["ct"]
                        meta = dict(sobj["meta"])
                    state.buckets[bucket][key] = {"data": bytes(sobj["data"]), "ct": ct, "meta": meta, "mtime": time.time(), "etag": sobj["etag"]}
                    xml = ('<CopyObjectResult><ETag>"%s"</ETag></CopyObjectResult>' % sobj["etag"]).encode("utf-8")
                    return self._send(200, xml, "application/xml", {"ETag": '"%s"' % sobj["etag"]})

                ct = self.headers.get("Content-Type") or "application/octet-stream"
                meta = {k[11:].lower(): v for k, v in self.headers.items() if k.lower().startswith("x-amz-meta-")}
                etag = "e%d" % (len(body) + len(key))
                state.buckets[bucket][key] = {"data": body, "ct": ct, "meta": meta, "mtime": time.time(), "etag": etag}
                return self._send(200, b"", "application/xml", {"ETag": '"%s"' % etag})

        def do_POST(self):
            bucket, key, qs, body = self._parse()
            with state.lock:
                if bucket not in state.buckets:
                    return self._err(404, "NoSuchBucket", "No such bucket")
                # Batch DeleteObjects
                if "delete" in qs:
                    root = ET.fromstring(body)
                    for el in root.iter():
                        if el.tag.rsplit("}", 1)[-1] == "Key" and el.text:
                            state.buckets[bucket].pop(el.text, None)
                    return self._send(200, b"<DeleteResult></DeleteResult>")
                # CreateMultipartUpload
                if "uploads" in qs:
                    uid_s = "up-%d" % (len(state.uploads) + 1)
                    state.uploads[uid_s] = {"bucket": bucket, "key": key, "ct": self.headers.get("Content-Type") or "application/octet-stream", "parts": {}}
                    xml = ("<InitiateMultipartUploadResult><UploadId>%s</UploadId></InitiateMultipartUploadResult>" % uid_s).encode("utf-8")
                    return self._send(200, xml)
                # CompleteMultipartUpload
                if "uploadId" in qs:
                    up = state.uploads.pop(qs["uploadId"], None)
                    if not up:
                        return self._err(404, "NoSuchUpload", "No upload")
                    merged = b"".join(up["parts"][n] for n in sorted(up["parts"]))
                    etag = "mp-%d" % len(merged)
                    state.buckets[bucket][up["key"]] = {"data": merged, "ct": up["ct"], "meta": {}, "mtime": time.time(), "etag": etag}
                    xml = ('<CompleteMultipartUploadResult><ETag>"%s"</ETag></CompleteMultipartUploadResult>' % etag).encode("utf-8")
                    return self._send(200, xml, "application/xml", {"ETag": '"%s"' % etag})
                return self._err(400, "InvalidRequest", "Unknown POST")

        def do_DELETE(self):
            bucket, key, qs, _ = self._parse()
            with state.lock:
                if "uploadId" in qs:
                    state.uploads.pop(qs["uploadId"], None)
                    return self._send(204, b"")
                if bucket not in state.buckets:
                    return self._err(404, "NoSuchBucket", "No such bucket")
                if not key:
                    if state.buckets[bucket]:
                        return self._err(409, "BucketNotEmpty", "Bucket is not empty")
                    del state.buckets[bucket]
                    return self._send(204, b"")
                state.buckets[bucket].pop(key, None)
                return self._send(204, b"")

    return FakeS3Handler


class S3StudioTest(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.old_home = os.environ.get("AIHUB_HOME")
        os.environ["AIHUB_HOME"] = self.td.name
        self.box = secretbox.Box(store.ui_dir())
        s3studio.POOL.close_all()

        # Start two independent mock S3 servers to test multi-connection & cross-connection copy!
        self.s1_state = FakeS3State()
        self.s1 = ThreadingHTTPServer(("127.0.0.1", 0), _make_s3_handler(self.s1_state))
        self.s1_port = self.s1.server_address[1]
        threading.Thread(target=self.s1.serve_forever, daemon=True).start()

        self.s2_state = FakeS3State()
        self.s2 = ThreadingHTTPServer(("127.0.0.1", 0), _make_s3_handler(self.s2_state))
        self.s2_port = self.s2.server_address[1]
        threading.Thread(target=self.s2.serve_forever, daemon=True).start()

        self.c1 = s3studio.save(self.box, {
            "name": "MinIO Primary",
            "provider": "minio",
            "endpoint": "http://127.0.0.1:%d" % self.s1_port,
            "region": "us-east-1",
            "access_key": "AKIAEXAMPLE123",
            "secret_key": "supersecretkey123",
            "path_style": True,
        })
        self.c2 = s3studio.save(self.box, {
            "name": "Backup R2",
            "provider": "r2",
            "endpoint": "http://127.0.0.1:%d" % self.s2_port,
            "region": "auto",
            "access_key": "R2KEY456",
            "secret_key": "r2secret456",
            "path_style": True,
        })

    def tearDown(self):
        s3studio.POOL.close_all()
        self.s1.shutdown()
        self.s1.server_close()
        self.s2.shutdown()
        self.s2.server_close()
        if self.old_home is None:
            os.environ.pop("AIHUB_HOME", None)
        else:
            os.environ["AIHUB_HOME"] = self.old_home
        self.td.cleanup()

    def test_multi_connection_secrets_and_restricted_iam_test(self):
        conns = s3studio.connections()
        self.assertEqual(len(conns), 2)
        self.assertTrue(conns[0]["has_secret"])
        self.assertNotIn("secret_key", conns[0])
        self.assertNotIn("supersecretkey123", json.dumps(conns))

        # Blank secret on update preserves stored secret
        updated = s3studio.save(self.box, {"id": self.c1["id"], "name": "MinIO Prod", "provider": "minio", "endpoint": self.c1["endpoint"], "region": "us-east-1"})
        self.assertEqual(updated["name"], "MinIO Prod")
        self.assertTrue(updated["has_secret"])

        # Test connection works and sends AWS4-HMAC-SHA256
        s3studio.create_bucket(self.box, self.c1["id"], "analytics")
        t = s3studio.test_connection(self.box, {"id": self.c1["id"]})
        self.assertTrue(t["ok"])
        self.assertEqual(t["buckets"], 1)
        self.assertIn("AWS4-HMAC-SHA256", self.s1_state.last_auth)

        # Restricted IAM fallback via default_buckets when ListBuckets returns 403
        self.s1_state.deny_list_buckets = True
        t_denied = s3studio.test_connection(self.box, {"id": self.c1["id"]})
        self.assertFalse(t_denied["ok"])
        t_scoped = s3studio.test_connection(self.box, {"id": self.c1["id"], "default_buckets": "analytics"})
        self.assertTrue(t_scoped["ok"])
        self.assertEqual(t_scoped["mode"], "bucket")

    def test_keepalive_pool_reuses_connections(self):
        s3studio.create_bucket(self.box, self.c1["id"], "poolb")
        for i in range(10):
            s3studio.put_text(self.box, self.c1["id"], "poolb", "f%d.txt" % i, "hi %d" % i)
        # Keep-alive pool should reuse far fewer TCP sockets than total requests
        self.assertGreaterEqual(self.s1_state.req_count, 11)
        self.assertLessEqual(self.s1_state.new_conns, 3)

    def test_full_operations_multipart_preview_meta_rename_delete(self):
        cid = self.c1["id"]
        s3studio.create_bucket(self.box, cid, "data")
        s3studio.mkdir(self.box, cid, "data", "reports/2026")
        s3studio.put_text(self.box, cid, "data", "reports/2026/sales.csv", "region,rev\nUS,100\nEU,250\n")
        s3studio.put_text(self.box, cid, "data", "reports/2026/my config.json", '{"ok":true}')

        # ListObjectsV2 returns folders & objects cleanly (including keys with spaces encoded as +)
        r0 = s3studio.list_objects(self.box, cid, "data", prefix="")
        self.assertEqual([f["name"] for f in r0["folders"]], ["reports"])
        r1 = s3studio.list_objects(self.box, cid, "data", prefix="reports/2026/")
        self.assertEqual(sorted(o["name"] for o in r1["objects"]), ["my config.json", "sales.csv"])

        # Preview CSV returns parsed columns & rows
        pv = s3studio.preview_object(self.box, cid, "data", "reports/2026/sales.csv")
        self.assertEqual(pv["kind"], "csv")
        self.assertEqual(pv["csv_columns"], ["region", "rev"])
        self.assertEqual(pv["csv_rows"], [["US", "100"], ["EU", "250"]])

        # Metadata update via CopyObject REPLACE (also verifies URL encoding of space in x-amz-copy-source)
        m = s3studio.update_metadata(self.box, cid, "data", "reports/2026/my config.json", content_type="application/json", metadata={"owner": "team-a"})
        self.assertEqual(m["metadata"].get("owner"), "team-a")

        # Streaming upload + automatic concurrent Multipart Upload (temporarily lower threshold)
        big = b"A" * (600 * 1024)
        old_th, old_ps = s3studio.MULTIPART_THRESHOLD, s3studio.PART_SIZE
        try:
            s3studio.MULTIPART_THRESHOLD = 128 * 1024
            s3studio.PART_SIZE = 200 * 1024
            up = s3studio.upload_stream(self.box, cid, "data", "big.bin", io.BytesIO(big), len(big), content_type="application/octet-stream")
            self.assertTrue(up["ok"])
            self.assertEqual(up["size"], len(big))
            self.assertEqual(self.s1_state.buckets["data"]["big.bin"]["data"], big)
        finally:
            s3studio.MULTIPART_THRESHOLD, s3studio.PART_SIZE = old_th, old_ps

        # Binary preview returns hex dump & Range truncation
        bpv = s3studio.preview_object(self.box, cid, "data", "big.bin", max_bytes=4096)
        self.assertEqual(bpv["kind"], "binary")
        self.assertTrue(bpv["truncated"])
        self.assertIn("41 41 41", bpv["hex"])

        # Folder rename (parallel copy + batch delete)
        rn = s3studio.rename_item(self.box, cid, "data", "reports/2026/", "2027", is_dir=True)
        self.assertTrue(rn["ok"])
        r2 = s3studio.list_objects(self.box, cid, "data", prefix="reports/2027/", refresh=True)
        self.assertEqual(sorted(o["name"] for o in r2["objects"]), ["my config.json", "sales.csv"])
        self.assertNotIn("reports/2026/sales.csv", self.s1_state.buckets["data"])

        # Folder stats
        st = s3studio.folder_stats(self.box, cid, "data", prefix="reports/2027/")
        self.assertEqual(st["objects"], 2)
        self.assertGreater(st["bytes"], 20)

        # Presigned URL
        pre = s3studio.presign_url(self.box, cid, "data", "reports/2027/sales.csv", method="GET", expires=600)
        self.assertIn("X-Amz-Algorithm=AWS4-HMAC-SHA256", pre["url"])
        self.assertIn("X-Amz-Signature=", pre["url"])

        # Zip build
        tmp_zip, zname = s3studio.build_zip(self.box, cid, "data", [{"key": "reports/2027/", "dir": True}])
        try:
            with zipfile.ZipFile(tmp_zip) as zf:
                self.assertIn("2027/sales.csv", zf.namelist())
        finally:
            os.remove(tmp_zip)

        # Recursive folder delete via batch ?delete
        dl = s3studio.delete_objects(self.box, cid, "data", prefixes=["reports/"])
        self.assertGreaterEqual(dl["deleted"], 2)
        self.assertNotIn("reports/2027/sales.csv", self.s1_state.buckets["data"])

    def test_cross_connection_copy_move_and_local_sync(self):
        c1, c2 = self.c1["id"], self.c2["id"]
        s3studio.create_bucket(self.box, c1, "srcb")
        s3studio.create_bucket(self.box, c2, "dstb")
        s3studio.put_text(self.box, c1, "srcb", "pkg/a.txt", "alpha")
        s3studio.put_text(self.box, c1, "srcb", "pkg/sub/b.txt", "beta")

        # Cross-connection copy of whole folder
        cp = s3studio.copy_or_move(self.box, c1, "srcb", [{"key": "pkg/", "dir": True}], c2, "dstb", dst_prefix="mirror/", move=False)
        self.assertTrue(cp["ok"])
        self.assertEqual(cp["count"], 2)
        self.assertEqual(self.s2_state.buckets["dstb"]["mirror/pkg/a.txt"]["data"], b"alpha")
        self.assertEqual(self.s2_state.buckets["dstb"]["mirror/pkg/sub/b.txt"]["data"], b"beta")

        # Direct local disk -> S3 parallel upload & S3 -> local disk parallel download
        src_dir = os.path.join(self.td.name, "local_in")
        dst_dir = os.path.join(self.td.name, "local_out")
        os.makedirs(os.path.join(src_dir, "nested"))
        os.makedirs(dst_dir)
        with open(os.path.join(src_dir, "one.txt"), "w") as f:
            f.write("111")
        with open(os.path.join(src_dir, "nested", "two.txt"), "w") as f:
            f.write("222")

        up_job = s3studio.start_local_upload(self.box, c1, "srcb", "synced/", [src_dir])
        for _ in range(100):
            js = {j["id"]: j for j in s3studio.list_jobs()}
            if js[up_job["id"]]["state"] != "running":
                break
            time.sleep(0.02)
        self.assertEqual(js[up_job["id"]]["state"], "done")
        self.assertEqual(self.s1_state.buckets["srcb"]["synced/local_in/nested/two.txt"]["data"], b"222")

        dl_job = s3studio.start_local_download(self.box, c1, "srcb", [{"key": "synced/local_in/", "dir": True}], dst_dir)
        for _ in range(100):
            js = {j["id"]: j for j in s3studio.list_jobs()}
            if js[dl_job["id"]]["state"] != "running":
                break
            time.sleep(0.02)
        self.assertEqual(js[dl_job["id"]]["state"], "done")
        with open(os.path.join(dst_dir, "local_in", "nested", "two.txt")) as f:
            self.assertEqual(f.read(), "222")

    def test_fast_finder_parallel_index_globs_sizes_and_multi_conn(self):
        c1, c2 = self.c1["id"], self.c2["id"]
        s3studio.create_bucket(self.box, c1, "lake")
        s3studio.create_bucket(self.box, c2, "archive")
        s3studio.put_text(self.box, c1, "lake", "2026/orders/jan.parquet", "x" * 2048)
        s3studio.put_text(self.box, c1, "lake", "2026/orders/feb.csv", "a,b\n1,2\n")
        s3studio.put_text(self.box, c1, "lake", "2025/logs/app.log", "hello")
        s3studio.put_text(self.box, c2, "archive", "2026/orders/backup.parquet", "y" * 4096)

        # Wait briefly for index build
        r = s3studio.find_objects(self.box, c1, bucket="lake", q="orders *.parquet >1kb", scope="bucket", refresh=True)
        for _ in range(50):
            if not r["indexing"]:
                break
            time.sleep(0.02)
            r = s3studio.find_objects(self.box, c1, bucket="lake", q="orders *.parquet >1kb", scope="bucket")
        self.assertEqual([i["key"] for i in r["items"]], ["2026/orders/jan.parquet"])

        # Cross-connection search ("all" scope) finds matches across both S3 servers!
        r_all = s3studio.find_objects(self.box, c1, bucket="lake", q="ext:parquet", scope="all", refresh=True)
        for _ in range(50):
            if not r_all["indexing"]:
                break
            time.sleep(0.02)
            r_all = s3studio.find_objects(self.box, c1, bucket="lake", q="ext:parquet", scope="all")
        found_keys = {(i["conn_id"], i["bucket"], i["key"]) for i in r_all["items"]}
        self.assertIn((c1, "lake", "2026/orders/jan.parquet"), found_keys)
        self.assertIn((c2, "archive", "2026/orders/backup.parquet"), found_keys)

        # Incremental update: newly created object is immediately searchable
        s3studio.put_text(self.box, c1, "lake", "2026/orders/fresh_find.json", "{}")
        r_new = s3studio.find_objects(self.box, c1, bucket="lake", q="fresh_find", scope="bucket")
        self.assertEqual([i["key"] for i in r_new["items"]], ["2026/orders/fresh_find.json"])

    def test_readonly_blocks_mutations(self):
        ro = s3studio.save(self.box, {
            "name": "RO MinIO",
            "provider": "minio",
            "endpoint": "http://127.0.0.1:%d" % self.s1_port,
            "region": "us-east-1",
            "access_key": "AKIA",
            "secret_key": "SECRET",
            "readonly": True,
        })
        with self.assertRaises(PermissionError):
            s3studio.create_bucket(self.box, ro["id"], "nope")
        with self.assertRaises(PermissionError):
            s3studio.put_text(self.box, ro["id"], "nope", "a.txt", "x")
        with self.assertRaises(PermissionError):
            s3studio.delete_objects(self.box, ro["id"], "nope", keys=["a.txt"])

    def test_server_http_routes_streaming_upload_and_download(self):
        old_box, old_addr = S.BOX, dict(S.ADDR)
        S.BOX = self.box
        srv = ThreadingHTTPServer(("127.0.0.1", 0), S.H)
        port = srv.server_address[1]
        S.ADDR["port"] = port
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            s3studio.create_bucket(self.box, self.c1["id"], "httpb")
            hdrs = {"Cookie": "aihub_ui=" + S.TOKEN, "X-AIHub-UI": "1", "Host": "127.0.0.1:%d" % port}

            # Raw binary streaming upload via POST /api/s3/upload
            payload = b"hello streaming s3 world!" * 200
            c = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
            c.request("POST", "/api/s3/upload?id=%s&bucket=httpb&key=dir/stream.bin" % self.c1["id"], body=payload, headers=dict(hdrs, **{"Content-Type": "application/octet-stream"}))
            resp = c.getresponse()
            body = json.loads(resp.read().decode("utf-8"))
            self.assertEqual(resp.status, 200)
            self.assertTrue(body["ok"])
            self.assertEqual(body["size"], len(payload))

            # Streaming download with Range header via GET /api/s3/download
            c.request("GET", "/api/s3/download?id=%s&bucket=httpb&key=dir/stream.bin" % self.c1["id"], headers=dict(hdrs, Range="bytes=0-24"))
            resp2 = c.getresponse()
            got = resp2.read()
            self.assertEqual(resp2.status, 206)
            self.assertEqual(got, b"hello streaming s3 world!")
            self.assertIn("attachment", resp2.getheader("Content-Disposition") or "")
            c.close()
        finally:
            srv.shutdown()
            srv.server_close()
            S.BOX = old_box
            S.ADDR.update(old_addr)


if __name__ == "__main__":
    unittest.main()
