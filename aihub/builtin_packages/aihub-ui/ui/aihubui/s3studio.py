"""S3 Browser: stdlib-only, multi-connection, high-speed S3-compatible object storage backend.

Zero external dependencies (no boto3, no subprocess startup):
  * Persistent HTTP/1.1 keep-alive connection pool per endpoint (reuses TCP + TLS sockets, TCP_NODELAY)
  * Full AWS Signature Version 4 (path-style & virtual-hosted-style, anonymous public buckets, presigned URLs)
  * Parallel prefix fan-out background key index for instant Fast Finder across folders, buckets & connections
  * Parallel bulk operations: batch DeleteObjects (1000/req), server-side CopyObject, cross-connection streaming pipe,
    automatic concurrent Multipart Upload (>16 MB), direct local-disk <-> S3 parallel transfers, Range-based previews.

Connections live in ~/.aihub/ui/s3studio.json WITHOUT secrets; access_key / secret_key / session_token live encrypted
in secretbox under `s3conn:<id>`."""
import base64
import csv
import datetime
import email.utils
import fnmatch
import hashlib
import hmac
import http.client
import io
import ipaddress
import json
import mimetypes
import os
import queue
import re
import socket
import ssl
import tempfile
import threading
import time
import uuid
import xml.etree.ElementTree as ET
import zipfile
from concurrent.futures import ThreadPoolExecutor, as_completed
from urllib.parse import quote, unquote, unquote_plus, urlsplit

from . import store

SECRET_PREFIX = "s3conn:"
ID_RE = re.compile(r"^[0-9a-f]{8}$")
BUCKET_RE = re.compile(r"^[a-z0-9][a-z0-9.\-]{1,61}[a-z0-9]$")
EMPTY_SHA256 = hashlib.sha256(b"").hexdigest()
MULTIPART_THRESHOLD = 16 * 1024 * 1024      # 16 MB: single PUT below, concurrent multipart above
PART_SIZE = 8 * 1024 * 1024                 # 8 MB per multipart part (>= 5 MB S3 minimum)
STREAM_CHUNK = 256 * 1024                   # 256 KB streaming I/O buffer
LIST_CACHE_TTL = 15.0                       # short cache for instant back/forward navigation
BUCKET_CACHE_TTL = 30.0
INDEX_TTL = 600.0                           # 10 min background key index TTL
INDEX_CAP = 200_000                         # safety cap per bucket (~24 MB max)

_conn_lock = threading.Lock()
_cache_lock = threading.Lock()
_index_lock = threading.Lock()
_job_lock = threading.Lock()
_sig_lock = threading.Lock()

_list_cache = {}                            # key -> (ts, result_dict)
_bucket_cache = {}                          # cid -> (ts, buckets_list)
_indexes = {}                               # (cid, bucket) -> index entry dict
_jobs = {}                                  # job_id -> job state dict
_sig_keys = {}                              # (secret, date_stamp, region) -> bytes

PROVIDERS = [
    {"key": "aws", "title": "AWS S3", "endpoint": "", "region": "us-east-1", "path_style": False,
     "hint": "Leave endpoint blank for standard AWS S3 (s3.<region>.amazonaws.com)."},
    {"key": "minio", "title": "MinIO", "endpoint": "http://127.0.0.1:9000", "region": "us-east-1", "path_style": True,
     "hint": "Self-hosted MinIO server (path-style addressing)."},
    {"key": "r2", "title": "Cloudflare R2", "endpoint": "https://<account_id>.r2.cloudflarestorage.com", "region": "auto", "path_style": True,
     "hint": "Use region 'auto' and your R2 S3 API token."},
    {"key": "spaces", "title": "DO Spaces", "endpoint": "https://nyc3.digitaloceanspaces.com", "region": "nyc3", "path_style": False,
     "hint": "DigitalOcean Spaces endpoint for your datacenter region."},
    {"key": "b2", "title": "Backblaze B2", "endpoint": "https://s3.us-west-004.backblazeb2.com", "region": "us-west-004", "path_style": True,
     "hint": "Backblaze B2 S3-compatible endpoint and Application Key."},
    {"key": "wasabi", "title": "Wasabi", "endpoint": "https://s3.us-east-1.wasabisys.com", "region": "us-east-1", "path_style": True,
     "hint": "Wasabi Hot Cloud Storage S3 endpoint."},
    {"key": "gcs", "title": "Google GCS", "endpoint": "https://storage.googleapis.com", "region": "auto", "path_style": True,
     "hint": "Google Cloud Storage S3 Interoperability HMAC keys."},
    {"key": "ceph", "title": "Ceph / Custom", "endpoint": "http://127.0.0.1:9000", "region": "us-east-1", "path_style": True,
     "hint": "Ceph RGW, Garage, SeaweedFS, LocalStack, OCI, Alibaba OSS, or any S3 API."},
]
PROVIDER_KEYS = {p["key"] for p in PROVIDERS}

TEXT_EXTS = {
    ".txt", ".log", ".md", ".markdown", ".json", ".jsonl", ".ndjson", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf",
    ".env", ".xml", ".html", ".htm", ".css", ".scss", ".less", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py",
    ".sql", ".sh", ".bash", ".zsh", ".fish", ".ps1", ".bat", ".cmd", ".go", ".rs", ".java", ".kt", ".scala", ".c",
    ".h", ".cpp", ".hpp", ".cs", ".rb", ".php", ".pl", ".r", ".lua", ".swift", ".dart", ".tf", ".hcl", ".dockerfile",
    ".gitignore", ".gitattributes", ".csv", ".tsv", ".properties", ".graphql", ".proto", ".ipynb", ".tex", ".rst",
}
IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".avif"}
AUDIO_EXTS = {".mp3", ".wav", ".ogg", ".flac", ".m4a", ".aac", ".opus"}
VIDEO_EXTS = {".mp4", ".webm", ".mov", ".m4v", ".ogv"}


# ------------------------------------------------------------------ connection storage

def _path():
    return store.ui_dir("s3studio.json")


def _load():
    d = store._read(_path(), {})
    return d if isinstance(d, dict) and isinstance(d.get("connections"), list) else {"connections": []}


def _save(d):
    store._write(_path(), d)


def _mask_key(k):
    s = str(k or "").strip()
    if not s:
        return ""
    if len(s) <= 6:
        return s[:2] + "••••"
    return s[:4] + "••••" + s[-3:]


def _secret(box, cid):
    if not box or not cid:
        return {}
    raw = box.get_all().get(SECRET_PREFIX + str(cid))
    if not raw:
        return {}
    try:
        d = json.loads(raw)
        return d if isinstance(d, dict) else {}
    except ValueError:
        return {}


def _public(c):
    return {
        "id": str(c.get("id") or ""),
        "name": str(c.get("name") or ""),
        "provider": str(c.get("provider") or "ceph"),
        "endpoint": str(c.get("endpoint") or ""),
        "region": str(c.get("region") or "us-east-1"),
        "path_style": bool(c.get("path_style", True)),
        "verify_tls": bool(c.get("verify_tls", True)),
        "default_buckets": str(c.get("default_buckets") or ""),
        "prefix": str(c.get("prefix") or ""),
        "readonly": bool(c.get("readonly", False)),
        "anonymous": bool(c.get("anonymous", False)),
        "access_key_masked": str(c.get("access_key_masked") or ""),
        "has_secret": bool(c.get("has_secret")),
        "has_token": bool(c.get("has_token")),
    }


def connections():
    return [_public(c) for c in _load()["connections"]]


def get(cid):
    return next((c for c in _load()["connections"] if c.get("id") == cid), None)


def _normalize_endpoint(provider, endpoint, region):
    ep = str(endpoint or "").strip().rstrip("/")
    if not ep:
        if provider == "aws":
            reg = (region or "us-east-1").strip() or "us-east-1"
            return "https://s3.%s.amazonaws.com" % reg
        raise ValueError("Enter an S3 endpoint URL (e.g. http://127.0.0.1:9000 or https://s3.amazonaws.com).")
    if "://" not in ep:
        ep = "https://" + ep
    u = urlsplit(ep)
    if u.scheme not in ("http", "https") or not u.hostname:
        raise ValueError("Endpoint must be a valid http:// or https:// URL.")
    return ep


def _parse_default_buckets(raw):
    out = []
    for part in re.split(r"[\s,;]+", str(raw or "").strip()):
        b = part.strip().strip("/")
        if b and b not in out:
            out.append(b)
    return out


def save(box, b):
    """Create or update an S3 connection. Blank secret fields keep existing secrets."""
    name = str(b.get("name") or "").strip()[:60]
    if not name:
        raise ValueError("Give the connection a name.")
    provider = str(b.get("provider") or "ceph").strip().lower()
    if provider not in PROVIDER_KEYS:
        provider = "ceph"
    region = str(b.get("region") or ("auto" if provider in ("r2", "gcs") else "us-east-1")).strip()[:64] or "us-east-1"
    endpoint = _normalize_endpoint(provider, b.get("endpoint") or "", region)
    cid = str(b.get("id") or "").strip()
    with _conn_lock:
        d = _load()
        cur = next((c for c in d["connections"] if c.get("id") == cid), None) if cid else None
        if cid and not cur:
            raise ValueError("That connection no longer exists.")
        if not cur:
            cur = {"id": uuid.uuid4().hex[:8]}
            d["connections"].append(cur)
        cur.update(
            name=name,
            provider=provider,
            endpoint=endpoint,
            region=region,
            path_style=bool(b.get("path_style", provider != "aws" and provider != "spaces")),
            verify_tls=bool(b.get("verify_tls", True)),
            default_buckets=str(b.get("default_buckets") or "").strip()[:1000],
            prefix=str(b.get("prefix") or "").strip().lstrip("/")[:500],
            readonly=bool(b.get("readonly", False)),
            anonymous=bool(b.get("anonymous", False)),
        )
        sec = _secret(box, cur["id"])
        ak = str(b.get("access_key") or "").strip()
        sk = str(b.get("secret_key") or "").strip()
        st = str(b.get("session_token") or "").strip()
        if b.get("clear_secret"):
            sec.clear()
        else:
            if ak:
                sec["access_key"] = ak
            if sk:
                sec["secret_key"] = sk
            if st:
                sec["session_token"] = st
            elif b.get("clear_token"):
                sec.pop("session_token", None)
        cur["access_key_masked"] = _mask_key(sec.get("access_key", ""))
        cur["has_secret"] = bool(sec.get("access_key") and sec.get("secret_key"))
        cur["has_token"] = bool(sec.get("session_token"))
        if sec:
            box.put(SECRET_PREFIX + cur["id"], json.dumps(sec))
        else:
            box.remove(SECRET_PREFIX + cur["id"])
        _save(d)
        invalidate_conn(cur["id"])
        return _public(cur)


def delete(box, cid):
    with _conn_lock:
        d = _load()
        before = len(d["connections"])
        d["connections"] = [c for c in d["connections"] if c.get("id") != cid]
        if len(d["connections"]) == before:
            raise ValueError("That connection no longer exists.")
        _save(d)
        box.remove(SECRET_PREFIX + str(cid))
        invalidate_conn(cid)
        return True


def _resolve_conn(box, cid_or_dict):
    """Build a full runtime config dict (with secrets) from a saved id OR an unsaved form dict."""
    if isinstance(cid_or_dict, dict):
        b = cid_or_dict
        cid = str(b.get("id") or "").strip()
        saved = get(cid) if cid else None
        sec = _secret(box, cid) if cid else {}
        provider = str(b.get("provider") or (saved and saved.get("provider")) or "ceph").strip().lower()
        region = str(b.get("region") or (saved and saved.get("region")) or "us-east-1").strip() or "us-east-1"
        endpoint = _normalize_endpoint(provider, b.get("endpoint") if b.get("endpoint") is not None else (saved and saved.get("endpoint") or ""), region)
        return {
            "id": cid,
            "name": str(b.get("name") or (saved and saved.get("name")) or "Connection"),
            "provider": provider,
            "endpoint": endpoint,
            "region": region,
            "path_style": bool(b.get("path_style", saved.get("path_style", True) if saved else True)),
            "verify_tls": bool(b.get("verify_tls", saved.get("verify_tls", True) if saved else True)),
            "default_buckets": str(b.get("default_buckets") if b.get("default_buckets") is not None else (saved and saved.get("default_buckets") or "")),
            "prefix": str(b.get("prefix") if b.get("prefix") is not None else (saved and saved.get("prefix") or "")),
            "readonly": bool(b.get("readonly", saved.get("readonly", False) if saved else False)),
            "anonymous": bool(b.get("anonymous", saved.get("anonymous", False) if saved else False)),
            "access_key": str(b.get("access_key") or "").strip() or sec.get("access_key", ""),
            "secret_key": str(b.get("secret_key") or "").strip() or sec.get("secret_key", ""),
            "session_token": str(b.get("session_token") or "").strip() or ("" if b.get("clear_token") else sec.get("session_token", "")),
        }
    c = get(str(cid_or_dict or ""))
    if not c:
        raise ValueError("Connection not found.")
    sec = _secret(box, c["id"])
    return dict(
        c,
        access_key=sec.get("access_key", ""),
        secret_key=sec.get("secret_key", ""),
        session_token=sec.get("session_token", ""),
    )


def _check_writable(cfg):
    if cfg.get("readonly"):
        raise PermissionError("This S3 connection is set to read-only.")


# ------------------------------------------------------------------ persistent HTTP/1.1 connection pool

class S3Error(Exception):
    def __init__(self, msg, status=400, code=""):
        super().__init__(msg)
        self.status = status
        self.code = code


class _Pool:
    """Thread-safe LIFO pool of keep-alive HTTP/HTTPS connections."""
    def __init__(self, max_per_host=32, idle_ttl=55.0):
        self._lock = threading.Lock()
        self._hosts = {}        # (scheme, host, port, verify_tls) -> LifoQueue
        self._max = max_per_host
        self._ttl = idle_ttl
        self._ssl_verified = None
        self._ssl_unverified = None

    def _ssl_ctx(self, verify):
        if verify:
            if self._ssl_verified is None:
                self._ssl_verified = ssl.create_default_context()
            return self._ssl_verified
        if self._ssl_unverified is None:
            self._ssl_unverified = ssl._create_unverified_context()
        return self._ssl_unverified

    def _q(self, key):
        with self._lock:
            q = self._hosts.get(key)
            if q is None:
                q = queue.LifoQueue(maxsize=self._max)
                self._hosts[key] = q
            return q

    def acquire(self, scheme, host, port, verify_tls=True, timeout=30.0):
        key = (scheme, host, port, bool(verify_tls))
        q = self._q(key)
        now = time.monotonic()
        while True:
            try:
                conn, ts = q.get_nowait()
            except queue.Empty:
                break
            if now - ts < self._ttl and conn.sock is not None:
                try:
                    conn.sock.settimeout(timeout)
                    return conn, key, True
                except OSError:
                    pass
            try:
                conn.close()
            except Exception:
                pass
        if scheme == "https":
            conn = http.client.HTTPSConnection(host, port, timeout=timeout, context=self._ssl_ctx(verify_tls))
        else:
            conn = http.client.HTTPConnection(host, port, timeout=timeout)
        return conn, key, False

    def release(self, key, conn, ok=True):
        if not ok or conn is None or conn.sock is None:
            try:
                if conn is not None:
                    conn.close()
            except Exception:
                pass
            return
        try:
            q = self._q(key)
            q.put_nowait((conn, time.monotonic()))
        except queue.Full:
            try:
                conn.close()
            except Exception:
                pass

    def close_all(self):
        with self._lock:
            qs = list(self._hosts.values())
            self._hosts.clear()
        for q in qs:
            while True:
                try:
                    conn, _ = q.get_nowait()
                    conn.close()
                except queue.Empty:
                    break
                except Exception:
                    pass


POOL = _Pool()


# ------------------------------------------------------------------ AWS Signature Version 4

def _uri_encode(s, keep_slash=False):
    return quote(str(s), safe="/-_.~" if keep_slash else "-_.~")


def _is_ip_or_local(host):
    h = (host or "").strip("[]").lower()
    if h in ("localhost", "") or h.endswith(".local"):
        return True
    try:
        ipaddress.ip_address(h)
        return True
    except ValueError:
        return False


def _signing_key(secret_key, date_stamp, region, service="s3"):
    k = (secret_key, date_stamp, region, service)
    with _sig_lock:
        hit = _sig_keys.get(k)
        if hit is not None:
            return hit
    k_date = hmac.new(("AWS4" + secret_key).encode("utf-8"), date_stamp.encode("ascii"), hashlib.sha256).digest()
    k_region = hmac.new(k_date, region.encode("utf-8"), hashlib.sha256).digest()
    k_service = hmac.new(k_region, service.encode("utf-8"), hashlib.sha256).digest()
    k_sign = hmac.new(k_service, b"aws4_request", hashlib.sha256).digest()
    with _sig_lock:
        if len(_sig_keys) >= 128:
            _sig_keys.clear()
        _sig_keys[k] = k_sign
    return k_sign


def _target_parts(cfg, bucket="", key=""):
    """Compute (scheme, connect_host, port, host_header, canonical_uri) for path-style or virtual-hosted-style."""
    u = urlsplit(cfg["endpoint"])
    scheme = u.scheme.lower()
    hostname = u.hostname
    port = u.port or (443 if scheme == "https" else 80)
    default_port = (scheme == "https" and port == 443) or (scheme == "http" and port == 80)
    base_path = u.path.rstrip("/")

    use_path_style = bool(cfg.get("path_style", True))
    if bucket and not use_path_style:
        # Virtual-hosted style fails on IPs/localhost, or dotted bucket names over HTTPS
        if _is_ip_or_local(hostname) or (scheme == "https" and "." in bucket) or not BUCKET_RE.match(bucket):
            use_path_style = True

    if bucket and not use_path_style:
        connect_host = "%s.%s" % (bucket, hostname)
        path = (base_path + "/" + _uri_encode(key.lstrip("/"), keep_slash=True)) if key else (base_path + "/")
    elif bucket:
        connect_host = hostname
        if key:
            path = "%s/%s/%s" % (base_path, _uri_encode(bucket), _uri_encode(key.lstrip("/"), keep_slash=True))
        else:
            path = "%s/%s" % (base_path, _uri_encode(bucket))
    else:
        connect_host = hostname
        path = base_path or "/"

    if not path.startswith("/"):
        path = "/" + path
    host_hdr = connect_host if default_port else "%s:%d" % (connect_host, port)
    return scheme, connect_host, port, host_hdr, path


def _canonical_query(params):
    if not params:
        return ""
    pairs = []
    for k, v in params.items():
        if v is None:
            continue
        pairs.append((_uri_encode(k), _uri_encode(v)))
    pairs.sort()
    return "&".join("%s=%s" % (k, v) for k, v in pairs)


def _sign_headers(cfg, method, host_hdr, canonical_uri, query_str, headers, payload_hash):
    """Return full HTTP headers dict with AWS SigV4 Authorization (or unsigned if anonymous)."""
    out = dict(headers or {})
    out["Host"] = host_hdr
    out.setdefault("Connection", "keep-alive")
    out.setdefault("User-Agent", "aihub-s3/1.0")
    if cfg.get("anonymous") or not (cfg.get("access_key") and cfg.get("secret_key")):
        return out

    now = datetime.datetime.now(datetime.timezone.utc)
    amz_date = now.strftime("%Y%m%dT%H%M%SZ")
    date_stamp = now.strftime("%Y%m%d")
    region = cfg.get("region") or "us-east-1"

    out["x-amz-date"] = amz_date
    out["x-amz-content-sha256"] = payload_hash
    if cfg.get("session_token"):
        out["x-amz-security-token"] = cfg["session_token"]

    # Sign host, all x-amz-*, content-md5, content-type if present
    to_sign = {}
    for k, v in out.items():
        lk = k.lower()
        if lk == "host" or lk.startswith("x-amz-") or lk in ("content-md5", "content-type"):
            to_sign[lk] = " ".join(str(v).strip().split())
    sorted_keys = sorted(to_sign)
    canonical_headers = "".join("%s:%s\n" % (k, to_sign[k]) for k in sorted_keys)
    signed_headers = ";".join(sorted_keys)
    canonical_request = "\n".join((method.upper(), canonical_uri, query_str, canonical_headers, signed_headers, payload_hash))

    scope = "%s/%s/s3/aws4_request" % (date_stamp, region)
    string_to_sign = "\n".join((
        "AWS4-HMAC-SHA256",
        amz_date,
        scope,
        hashlib.sha256(canonical_request.encode("utf-8")).hexdigest(),
    ))
    sig = hmac.new(_signing_key(cfg["secret_key"], date_stamp, region), string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()
    out["Authorization"] = "AWS4-HMAC-SHA256 Credential=%s/%s, SignedHeaders=%s, Signature=%s" % (
        cfg["access_key"], scope, signed_headers, sig,
    )
    return out


def _parse_xml_error(status, body):
    code, msg = "", ""
    if body:
        try:
            root = ET.fromstring(body)
            for el in root:
                tag = el.tag.rsplit("}", 1)[-1]
                if tag == "Code" and el.text:
                    code = el.text.strip()
                elif tag == "Message" and el.text:
                    msg = el.text.strip()
        except ET.ParseError:
            pass
    if code and msg:
        return code, "%s: %s (HTTP %d)" % (code, msg, status)
    if code:
        return code, "%s (HTTP %d)" % (code, status)
    if status == 403:
        return "AccessDenied", "Access denied (HTTP 403) — check keys, region, or bucket policy."
    if status == 404:
        return "NoSuchKey", "Not found (HTTP 404)."
    return "HTTP%d" % status, "S3 returned HTTP %d" % status


def _set_nodelay(conn):
    try:
        if conn.sock is not None:
            conn.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
    except OSError:
        pass


def _request(cfg, method, bucket="", key="", params=None, headers=None, body=b"", timeout=30.0, stream=False):
    """Execute one S3 HTTP request using the persistent connection pool.
    When stream=False: returns (status, resp_headers_lower, body_bytes).
    When stream=True: returns (status, resp_headers_lower, http_response, release_fn) and caller MUST call release_fn(ok)."""
    scheme, connect_host, port, host_hdr, canonical_uri = _target_parts(cfg, bucket, key)
    query_str = _canonical_query(params)
    target = canonical_uri + ("?" + query_str if query_str else "")
    payload = body if isinstance(body, (bytes, bytearray, memoryview)) else b""
    payload_hash = EMPTY_SHA256 if not payload else hashlib.sha256(payload).hexdigest()
    hdrs = dict(headers or {})
    if payload or method in ("PUT", "POST"):
        hdrs.setdefault("Content-Length", str(len(payload)))
    signed = _sign_headers(cfg, method, host_hdr, canonical_uri, query_str, hdrs, payload_hash)

    verify_tls = bool(cfg.get("verify_tls", True))
    last_err = None
    for attempt in range(2):
        conn, pkey, reused = POOL.acquire(scheme, connect_host, port, verify_tls=verify_tls, timeout=timeout)
        try:
            conn.putrequest(method, target, skip_host=True, skip_accept_encoding=True)
            for k, v in signed.items():
                conn.putheader(k, v)
            conn.endheaders(payload if payload else None)
            _set_nodelay(conn)
            resp = conn.getresponse()
            status = resp.status
            rh = {k.lower(): v for k, v in resp.getheaders()}
            keep = (rh.get("connection", "").lower() != "close")
            if stream:
                released = [False]

                def release(ok=True):
                    if released[0]:
                        return
                    released[0] = True
                    POOL.release(pkey, conn, ok=ok and keep)

                return status, rh, resp, release
            data = resp.read()
            POOL.release(pkey, conn, ok=keep)
            return status, rh, data
        except (http.client.RemoteDisconnected, http.client.BadStatusLine, ConnectionResetError, BrokenPipeError) as e:
            POOL.release(pkey, conn, ok=False)
            last_err = e
            if reused and attempt == 0:
                continue
            raise S3Error("Connection failed: %s" % e, 502)
        except (socket.timeout, TimeoutError) as e:
            POOL.release(pkey, conn, ok=False)
            raise S3Error("S3 timed out: %s" % e, 504)
        except ssl.SSLError as e:
            POOL.release(pkey, conn, ok=False)
            raise S3Error("TLS error (%s) — try turning off 'Verify TLS' for self-signed servers." % e, 502)
        except OSError as e:
            POOL.release(pkey, conn, ok=False)
            raise S3Error("Cannot reach %s: %s" % (cfg["endpoint"], e), 502)
    raise S3Error("Connection failed: %s" % last_err, 502)


def _strip_ns(tag):
    return tag.rsplit("}", 1)[-1]


def _parse_iso_time(s):
    if not s:
        return 0
    try:
        s = s.strip()
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        return int(datetime.datetime.fromisoformat(s).timestamp())
    except ValueError:
        try:
            return int(email.utils.parsedate_to_datetime(s).timestamp())
        except Exception:
            return 0


def _decode_key(raw, url_encoded):
    return unquote_plus(raw) if url_encoded else raw


# ------------------------------------------------------------------ cache & index invalidation

def invalidate_conn(cid):
    cid = str(cid or "")
    with _cache_lock:
        _bucket_cache.pop(cid, None)
        for k in [k for k in _list_cache if k[0] == cid]:
            _list_cache.pop(k, None)
    with _index_lock:
        for k in [k for k in _indexes if k[0] == cid]:
            _indexes.pop(k, None)


def invalidate_bucket(cid, bucket):
    cid = str(cid or "")
    with _cache_lock:
        for k in [k for k in _list_cache if k[0] == cid and k[1] == bucket]:
            _list_cache.pop(k, None)


def _index_add(cid, bucket, key, size=0, mtime=0, etag=""):
    with _index_lock:
        ent = _indexes.get((cid, bucket))
    if not ent:
        return
    with ent["lock"]:
        if key.endswith("/"):
            ent["dirs"].add(key)
        else:
            kl = key.lower()
            base = key.rsplit("/", 1)[-1].lower()
            # replace if present
            keys = ent["keys"]
            replaced = False
            for i, row in enumerate(keys):
                if row[0] == key:
                    keys[i] = (key, base, kl, int(size or 0), int(mtime or time.time()), str(etag or ""))
                    replaced = True
                    break
            if not replaced and len(keys) < ent["cap"]:
                keys.append((key, base, kl, int(size or 0), int(mtime or time.time()), str(etag or "")))
            # record ancestor dirs
            parts = key.split("/")[:-1]
            acc = ""
            for p in parts:
                acc += p + "/"
                ent["dirs"].add(acc)
            ent["count"] = len(keys)


def _index_remove(cid, bucket, removed_keys, removed_prefixes=()):
    with _index_lock:
        ent = _indexes.get((cid, bucket))
    if not ent:
        return
    rset = set(removed_keys or ())
    rpref = tuple(p if p.endswith("/") else p + "/" for p in (removed_prefixes or ()))
    with ent["lock"]:
        if rset or rpref:
            ent["keys"] = [
                row for row in ent["keys"]
                if row[0] not in rset and not (rpref and row[0].startswith(rpref))
            ]
            if rpref or any(k.endswith("/") for k in rset):
                ent["dirs"] = {
                    d for d in ent["dirs"]
                    if d not in rset and not (rpref and d.startswith(rpref))
                }
            ent["count"] = len(ent["keys"])


# ------------------------------------------------------------------ core S3 operations

def test_connection(box, conn_spec):
    cfg = _resolve_conn(box, conn_spec)
    t0 = time.monotonic()
    try:
        status, _, body = _request(cfg, "GET", timeout=12.0)
        ms = int((time.monotonic() - t0) * 1000)
        if 200 <= status < 300:
            buckets = _parse_buckets_xml(body)
            return {"ok": True, "ms": ms, "buckets": len(buckets), "mode": "full"}
        code, msg = _parse_xml_error(status, body)
        # Fallback for restricted IAM keys that cannot call ListBuckets
        defaults = _parse_default_buckets(cfg.get("default_buckets"))
        if defaults and status in (400, 403, 405):
            b0 = defaults[0]
            st2, _, bd2 = _request(cfg, "GET", bucket=b0, params={"list-type": "2", "max-keys": "1"}, timeout=12.0)
            ms2 = int((time.monotonic() - t0) * 1000)
            if 200 <= st2 < 300:
                return {"ok": True, "ms": ms2, "buckets": len(defaults), "mode": "bucket", "note": "Verified bucket '%s' (ListBuckets restricted)" % b0}
            _, msg2 = _parse_xml_error(st2, bd2)
            return {"ok": False, "ms": ms2, "error": msg2}
        return {"ok": False, "ms": ms, "error": msg, "code": code}
    except S3Error as e:
        return {"ok": False, "ms": int((time.monotonic() - t0) * 1000), "error": str(e)}


def _parse_buckets_xml(body):
    out = []
    if not body:
        return out
    try:
        root = ET.fromstring(body)
    except ET.ParseError:
        return out
    for b in root.iter():
        if _strip_ns(b.tag) != "Bucket":
            continue
        name, created = "", 0
        for ch in b:
            t = _strip_ns(ch.tag)
            if t == "Name" and ch.text:
                name = ch.text.strip()
            elif t == "CreationDate" and ch.text:
                created = _parse_iso_time(ch.text)
        if name:
            out.append({"name": name, "created": created})
    out.sort(key=lambda x: x["name"].lower())
    return out


def list_buckets(box, cid, refresh=False):
    cfg = _resolve_conn(box, cid)
    now = time.monotonic()
    if not refresh:
        with _cache_lock:
            hit = _bucket_cache.get(cid)
            if hit and now - hit[0] < BUCKET_CACHE_TTL:
                return {"ok": True, "buckets": hit[1], "cached": True, "ms": 0}
    t0 = time.monotonic()
    defaults = _parse_default_buckets(cfg.get("default_buckets"))
    status, _, body = _request(cfg, "GET", timeout=15.0)
    ms = int((time.monotonic() - t0) * 1000)
    if 200 <= status < 300:
        buckets = _parse_buckets_xml(body)
        seen = {b["name"] for b in buckets}
        for name in defaults:
            if name not in seen:
                buckets.append({"name": name, "created": 0, "pinned": True})
        with _cache_lock:
            _bucket_cache[cid] = (time.monotonic(), buckets)
        return {"ok": True, "buckets": buckets, "cached": False, "ms": ms}
    if defaults and status in (400, 403, 405):
        buckets = [{"name": n, "created": 0, "pinned": True} for n in defaults]
        with _cache_lock:
            _bucket_cache[cid] = (time.monotonic(), buckets)
        return {"ok": True, "buckets": buckets, "cached": False, "ms": ms, "restricted": True}
    code, msg = _parse_xml_error(status, body)
    raise S3Error(msg, status, code)


def create_bucket(box, cid, bucket):
    cfg = _resolve_conn(box, cid)
    _check_writable(cfg)
    bucket = str(bucket or "").strip().strip("/")
    if not BUCKET_RE.match(bucket):
        raise ValueError("Bucket name must be 3–63 lowercase letters, digits, dots, or hyphens.")
    region = cfg.get("region") or "us-east-1"
    body = b""
    headers = {}
    if cfg.get("provider") == "aws" and region not in ("us-east-1", "auto", ""):
        body = ('<CreateBucketConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><LocationConstraint>%s</LocationConstraint></CreateBucketConfiguration>' % region).encode("utf-8")
        headers["Content-Type"] = "application/xml"
    status, _, resp = _request(cfg, "PUT", bucket=bucket, headers=headers, body=body, timeout=20.0)
    if not (200 <= status < 300):
        code, msg = _parse_xml_error(status, resp)
        raise S3Error(msg, status, code)
    with _cache_lock:
        _bucket_cache.pop(cid, None)
    return {"ok": True, "bucket": bucket}


def delete_bucket(box, cid, bucket):
    cfg = _resolve_conn(box, cid)
    _check_writable(cfg)
    bucket = str(bucket or "").strip().strip("/")
    if not bucket:
        raise ValueError("Missing bucket name.")
    status, _, resp = _request(cfg, "DELETE", bucket=bucket, timeout=20.0)
    if not (200 <= status < 300):
        code, msg = _parse_xml_error(status, resp)
        raise S3Error(msg, status, code)
    with _cache_lock:
        _bucket_cache.pop(cid, None)
    invalidate_bucket(cid, bucket)
    with _index_lock:
        _indexes.pop((cid, bucket), None)
    return {"ok": True, "bucket": bucket}


def _parse_list_v2(body, prefix="", show_markers=False):
    root = ET.fromstring(body)
    url_enc = False
    truncated = False
    next_token = ""
    folders = []
    objects = []

    for ch in root:
        t = _strip_ns(ch.tag)
        if t == "EncodingType" and (ch.text or "").strip().lower() == "url":
            url_enc = True
        elif t == "IsTruncated":
            truncated = (ch.text or "").strip().lower() == "true"
        elif t == "NextContinuationToken" and ch.text:
            next_token = ch.text.strip()

    for ch in root:
        t = _strip_ns(ch.tag)
        if t == "CommonPrefixes":
            for p in ch:
                if _strip_ns(p.tag) == "Prefix" and p.text:
                    pk = _decode_key(p.text, url_enc)
                    if pk == prefix:
                        continue
                    rel = pk[len(prefix):] if prefix and pk.startswith(prefix) else pk
                    name = rel.rstrip("/")
                    if name:
                        folders.append({"name": name, "key": pk, "dir": True, "size": 0, "mtime": 0})
        elif t == "Contents":
            k, sz, mt, etag, sc = "", 0, 0, "", ""
            for f in ch:
                ft = _strip_ns(f.tag)
                if ft == "Key" and f.text:
                    k = _decode_key(f.text, url_enc)
                elif ft == "Size" and f.text:
                    try:
                        sz = int(f.text)
                    except ValueError:
                        sz = 0
                elif ft == "LastModified" and f.text:
                    mt = _parse_iso_time(f.text)
                elif ft == "ETag" and f.text:
                    etag = f.text.strip().strip('"')
                elif ft == "StorageClass" and f.text:
                    sc = f.text.strip()
            if not k:
                continue
            if not show_markers and k == prefix:
                continue
            rel = k[len(prefix):] if prefix and k.startswith(prefix) else k
            if not show_markers and k.endswith("/") and sz == 0:
                # Some servers return empty folder markers in Contents too
                name = rel.rstrip("/")
                if name and not any(x["key"] == k for x in folders):
                    folders.append({"name": name, "key": k, "dir": True, "size": 0, "mtime": mt})
                continue
            objects.append({
                "name": rel or k,
                "key": k,
                "dir": False,
                "size": sz,
                "mtime": mt,
                "etag": etag,
                "storage_class": sc,
            })

    return folders, objects, truncated, next_token


def list_objects(box, cid, bucket, prefix="", token="", max_keys=1000, delimiter="/", refresh=False, show_markers=False):
    cfg = _resolve_conn(box, cid)
    bucket = str(bucket or "").strip()
    if not bucket:
        raise ValueError("Missing bucket name.")
    prefix = str(prefix or "")
    max_keys = max(1, min(1000, int(max_keys or 1000)))
    ckey = (cid, bucket, prefix, str(token or ""), max_keys, str(delimiter or ""), bool(show_markers))
    now = time.monotonic()
    if not refresh:
        with _cache_lock:
            hit = _list_cache.get(ckey)
            if hit and now - hit[0] < LIST_CACHE_TTL:
                return dict(hit[1], cached=True, ms=0)
    t0 = time.monotonic()
    params = {"list-type": "2", "max-keys": str(max_keys), "encoding-type": "url"}
    if prefix:
        params["prefix"] = prefix
    if delimiter:
        params["delimiter"] = delimiter
    if token:
        params["continuation-token"] = token
    status, _, body = _request(cfg, "GET", bucket=bucket, params=params, timeout=25.0)
    ms = int((time.monotonic() - t0) * 1000)
    if not (200 <= status < 300):
        code, msg = _parse_xml_error(status, body)
        raise S3Error(msg, status, code)
    folders, objects, truncated, next_token = _parse_list_v2(body, prefix=prefix, show_markers=show_markers)
    res = {
        "ok": True,
        "bucket": bucket,
        "prefix": prefix,
        "folders": folders,
        "objects": objects,
        "truncated": truncated,
        "next_token": next_token,
        "ms": ms,
        "cached": False,
    }
    with _cache_lock:
        if len(_list_cache) > 500:
            for k in sorted(_list_cache, key=lambda x: _list_cache[x][0])[:150]:
                _list_cache.pop(k, None)
        _list_cache[ckey] = (time.monotonic(), res)
    return res


def _list_all_keys(cfg, bucket, prefix="", cap=None, on_batch=None, cancel_ev=None):
    """Paginate ListObjectsV2 without delimiter to collect all keys under prefix."""
    out = []
    token = ""
    while True:
        if cancel_ev and cancel_ev.is_set():
            break
        params = {"list-type": "2", "max-keys": "1000", "encoding-type": "url"}
        if prefix:
            params["prefix"] = prefix
        if token:
            params["continuation-token"] = token
        status, _, body = _request(cfg, "GET", bucket=bucket, params=params, timeout=30.0)
        if not (200 <= status < 300):
            code, msg = _parse_xml_error(status, body)
            raise S3Error(msg, status, code)
        root = ET.fromstring(body)
        url_enc = False
        truncated = False
        token = ""
        for ch in root:
            t = _strip_ns(ch.tag)
            if t == "EncodingType" and (ch.text or "").strip().lower() == "url":
                url_enc = True
            elif t == "IsTruncated":
                truncated = (ch.text or "").strip().lower() == "true"
            elif t == "NextContinuationToken" and ch.text:
                token = ch.text.strip()
        batch = []
        for ch in root:
            if _strip_ns(ch.tag) != "Contents":
                continue
            k, sz, mt, etag = "", 0, 0, ""
            for f in ch:
                ft = _strip_ns(f.tag)
                if ft == "Key" and f.text:
                    k = _decode_key(f.text, url_enc)
                elif ft == "Size" and f.text:
                    try:
                        sz = int(f.text)
                    except ValueError:
                        sz = 0
                elif ft == "LastModified" and f.text:
                    mt = _parse_iso_time(f.text)
                elif ft == "ETag" and f.text:
                    etag = f.text.strip().strip('"')
            if k:
                batch.append((k, sz, mt, etag))
        if on_batch:
            on_batch(batch)
        else:
            out.extend(batch)
        if cap and ((len(out) >= cap) if not on_batch else False):
            break
        if not truncated or not token:
            break
    return out


def _parallel_list_prefix(cfg, bucket, prefix="", max_workers=12, on_batch=None, cancel_ev=None):
    """Fast parallel prefix fan-out: lists immediate CommonPrefixes, then paginates each sub-prefix concurrently."""
    params = {"list-type": "2", "max-keys": "1000", "delimiter": "/", "encoding-type": "url"}
    if prefix:
        params["prefix"] = prefix
    top_prefixes = []
    root_objs = []
    token = ""
    while True:
        if cancel_ev and cancel_ev.is_set():
            return root_objs
        if token:
            params["continuation-token"] = token
        status, _, body = _request(cfg, "GET", bucket=bucket, params=params, timeout=25.0)
        if not (200 <= status < 300):
            code, msg = _parse_xml_error(status, body)
            raise S3Error(msg, status, code)
        folders, objs, truncated, token = _parse_list_v2(body, prefix=prefix, show_markers=True)
        batch = [(o["key"], o["size"], o["mtime"], o["etag"]) for o in objs]
        if on_batch and batch:
            on_batch(batch)
        else:
            root_objs.extend(batch)
        for f in folders:
            top_prefixes.append(f["key"])
        if not truncated or not token:
            break

    if not top_prefixes:
        return root_objs

    workers = min(max_workers, max(1, len(top_prefixes)))
    collected = list(root_objs)
    lock = threading.Lock()

    def scan_one(p):
        if cancel_ev and cancel_ev.is_set():
            return
        if on_batch:
            _list_all_keys(cfg, bucket, prefix=p, on_batch=on_batch, cancel_ev=cancel_ev)
        else:
            rows = _list_all_keys(cfg, bucket, prefix=p, cancel_ev=cancel_ev)
            with lock:
                collected.extend(rows)

    with ThreadPoolExecutor(max_workers=workers) as ex:
        futs = [ex.submit(scan_one, p) for p in top_prefixes]
        for fut in as_completed(futs):
            fut.result()
    return collected


def head_object(box, cid, bucket, key):
    cfg = _resolve_conn(box, cid)
    status, rh, _ = _request(cfg, "HEAD", bucket=bucket, key=key, timeout=15.0)
    if not (200 <= status < 300):
        raise S3Error("Object not found or inaccessible (HTTP %d)." % status, status)
    meta = {k[11:]: v for k, v in rh.items() if k.startswith("x-amz-meta-")}
    return {
        "ok": True,
        "bucket": bucket,
        "key": key,
        "size": int(rh.get("content-length") or 0),
        "content_type": rh.get("content-type") or "application/octet-stream",
        "etag": (rh.get("etag") or "").strip('"'),
        "mtime": _parse_iso_time(rh.get("last-modified") or ""),
        "storage_class": rh.get("x-amz-storage-class") or "STANDARD",
        "sse": rh.get("x-amz-server-side-encryption") or "",
        "version_id": rh.get("x-amz-version-id") or "",
        "cache_control": rh.get("cache-control") or "",
        "content_disposition": rh.get("content-disposition") or "",
        "content_encoding": rh.get("content-encoding") or "",
        "metadata": meta,
    }


def update_metadata(box, cid, bucket, key, content_type="", metadata=None, cache_control="", content_disposition=""):
    cfg = _resolve_conn(box, cid)
    _check_writable(cfg)
    copy_src = "/%s/%s" % (_uri_encode(bucket), _uri_encode(key.lstrip("/"), keep_slash=True))
    hdrs = {
        "x-amz-copy-source": copy_src,
        "x-amz-metadata-directive": "REPLACE",
    }
    if content_type:
        hdrs["Content-Type"] = str(content_type).strip()
    if cache_control:
        hdrs["Cache-Control"] = str(cache_control).strip()
    if content_disposition:
        hdrs["Content-Disposition"] = str(content_disposition).strip()
    for k, v in (metadata or {}).items():
        ck = re.sub(r"[^a-z0-9\-_]", "", str(k).lower().strip())
        if ck:
            hdrs["x-amz-meta-" + ck] = str(v)
    status, _, body = _request(cfg, "PUT", bucket=bucket, key=key, headers=hdrs, timeout=30.0)
    if not (200 <= status < 300):
        code, msg = _parse_xml_error(status, body)
        raise S3Error(msg, status, code)
    return head_object(box, cid, bucket, key)


def _detect_kind(key, content_type):
    ext = os.path.splitext(key.lower())[1]
    ct = (content_type or "").split(";")[0].strip().lower()
    if ext == ".svg" or ct == "image/svg+xml":
        return "svg"
    if ext in IMAGE_EXTS or ct.startswith("image/"):
        return "image"
    if ext == ".pdf" or ct == "application/pdf":
        return "pdf"
    if ext in AUDIO_EXTS or ct.startswith("audio/"):
        return "audio"
    if ext in VIDEO_EXTS or ct.startswith("video/"):
        return "video"
    if ext in (".csv", ".tsv") or ct in ("text/csv", "text/tab-separated-values"):
        return "csv"
    if ext in (".json", ".jsonl", ".ndjson") or ct == "application/json":
        return "json"
    if ext in (".md", ".markdown") or ct == "text/markdown":
        return "markdown"
    if ext in TEXT_EXTS or ct.startswith("text/") or ct in ("application/xml", "application/javascript", "application/x-yaml"):
        return "text"
    return "binary"


def _hex_dump(data, limit=4096):
    buf = data[:limit]
    lines = []
    for off in range(0, len(buf), 16):
        chunk = buf[off:off + 16]
        hexp = " ".join("%02x" % b for b in chunk).ljust(47)
        asc = "".join(chr(b) if 32 <= b < 127 else "." for b in chunk)
        lines.append("%08x  %s  |%s|" % (off, hexp, asc))
    return "\n".join(lines)


def preview_object(box, cid, bucket, key, max_bytes=262144):
    """Fast Range-based preview (fetches at most max_bytes in a single HTTP round-trip!)."""
    cfg = _resolve_conn(box, cid)
    t0 = time.monotonic()
    ext_guess = _detect_kind(key, mimetypes.guess_type(key)[0] or "")
    # For media/pdf, just HEAD — browser streams directly from /api/s3/raw with Range support!
    if ext_guess in ("image", "pdf", "audio", "video"):
        info = head_object(box, cid, bucket, key)
        info["kind"] = ext_guess
        info["ms"] = int((time.monotonic() - t0) * 1000)
        return info

    max_bytes = max(4096, min(2 * 1024 * 1024, int(max_bytes or 262144)))
    status, rh, data = _request(cfg, "GET", bucket=bucket, key=key, headers={"Range": "bytes=0-%d" % (max_bytes - 1)}, timeout=20.0)
    if status == 416:
        # Empty object (0 bytes)
        info = head_object(box, cid, bucket, key)
        info.update(kind=_detect_kind(key, info["content_type"]), text="", truncated=False, ms=int((time.monotonic() - t0) * 1000))
        return info
    if not (200 <= status < 300):
        code, msg = _parse_xml_error(status, data)
        raise S3Error(msg, status, code)

    total = len(data)
    cr = rh.get("content-range") or ""
    m = re.search(r"/(\d+)$", cr)
    if m:
        total = int(m.group(1))
    elif "content-length" in rh:
        try:
            total = int(rh["content-length"])
        except ValueError:
            pass

    ct = rh.get("content-type") or mimetypes.guess_type(key)[0] or "application/octet-stream"
    kind = _detect_kind(key, ct)
    # Detect UTF-8 text even for extensionless files
    if kind == "binary" and data and b"\x00" not in data[:4096]:
        try:
            data.decode("utf-8")
            kind = "text"
        except UnicodeDecodeError:
            pass

    meta = {k[11:]: v for k, v in rh.items() if k.startswith("x-amz-meta-")}
    out = {
        "ok": True,
        "bucket": bucket,
        "key": key,
        "size": total,
        "content_type": ct,
        "etag": (rh.get("etag") or "").strip('"'),
        "mtime": _parse_iso_time(rh.get("last-modified") or ""),
        "storage_class": rh.get("x-amz-storage-class") or "STANDARD",
        "sse": rh.get("x-amz-server-side-encryption") or "",
        "cache_control": rh.get("cache-control") or "",
        "content_disposition": rh.get("content-disposition") or "",
        "metadata": meta,
        "kind": kind,
        "truncated": total > len(data),
        "ms": int((time.monotonic() - t0) * 1000),
    }

    if kind in ("text", "json", "csv", "markdown", "svg"):
        text = data.decode("utf-8", errors="replace")
        out["text"] = text
        if kind == "csv":
            delim = "\t" if key.lower().endswith(".tsv") else ","
            try:
                rows = list(csv.reader(io.StringIO(text), delimiter=delim))
                if rows:
                    out["csv_columns"] = rows[0][:80]
                    out["csv_rows"] = [r[:80] for r in rows[1:101]]
            except csv.Error:
                pass
    elif kind == "binary":
        out["hex"] = _hex_dump(data, 4096)
    return out


def stream_object(box, cid, bucket, key, range_header=None):
    cfg = _resolve_conn(box, cid)
    hdrs = {}
    if range_header:
        hdrs["Range"] = range_header
    return _request(cfg, "GET", bucket=bucket, key=key, headers=hdrs, timeout=60.0, stream=True)


def _put_single(cfg, bucket, key, data, content_type=""):
    ct = content_type or mimetypes.guess_type(key)[0] or "application/octet-stream"
    hdrs = {"Content-Type": ct}
    status, rh, resp = _request(cfg, "PUT", bucket=bucket, key=key, headers=hdrs, body=data, timeout=120.0)
    if not (200 <= status < 300):
        code, msg = _parse_xml_error(status, resp)
        raise S3Error(msg, status, code)
    return (rh.get("etag") or "").strip('"')


def _multipart_upload(cfg, bucket, key, reader_fn, content_type="", part_size=PART_SIZE, workers=6, on_progress=None, cancel_ev=None):
    """Concurrent S3 Multipart Upload with bounded in-flight memory (workers * part_size)."""
    ct = content_type or mimetypes.guess_type(key)[0] or "application/octet-stream"
    st, _, body = _request(cfg, "POST", bucket=bucket, key=key, params={"uploads": ""}, headers={"Content-Type": ct}, timeout=30.0)
    if not (200 <= st < 300):
        code, msg = _parse_xml_error(st, body)
        raise S3Error(msg, st, code)
    root = ET.fromstring(body)
    upload_id = ""
    for el in root.iter():
        if _strip_ns(el.tag) == "UploadId" and el.text:
            upload_id = el.text.strip()
            break
    if not upload_id:
        raise S3Error("S3 did not return a multipart UploadId", 502)

    parts = []
    total_bytes = 0
    try:
        def upload_part(pnum, chunk):
            if cancel_ev and cancel_ev.is_set():
                raise S3Error("Upload cancelled", 499)
            pst, prh, pbody = _request(
                cfg, "PUT", bucket=bucket, key=key,
                params={"partNumber": str(pnum), "uploadId": upload_id},
                body=chunk, timeout=180.0,
            )
            if not (200 <= pst < 300):
                code, msg = _parse_xml_error(pst, pbody)
                raise S3Error(msg, pst, code)
            if on_progress:
                on_progress(len(chunk))
            return pnum, (prh.get("etag") or "").strip('"')

        in_flight = []
        pnum = 0
        with ThreadPoolExecutor(max_workers=workers) as ex:
            while True:
                if cancel_ev and cancel_ev.is_set():
                    raise S3Error("Upload cancelled", 499)
                chunk = reader_fn(part_size)
                if not chunk:
                    break
                pnum += 1
                total_bytes += len(chunk)
                in_flight.append(ex.submit(upload_part, pnum, chunk))
                if len(in_flight) >= workers:
                    parts.append(in_flight.pop(0).result())
            for fut in in_flight:
                parts.append(fut.result())

        if not parts:
            # 0-byte fallback
            _request(cfg, "DELETE", bucket=bucket, key=key, params={"uploadId": upload_id}, timeout=15.0)
            return _put_single(cfg, bucket, key, b"", ct), 0

        parts.sort(key=lambda x: x[0])
        xml_parts = "".join("<Part><PartNumber>%d</PartNumber><ETag>\"%s\"</ETag></Part>" % (n, et) for n, et in parts)
        comp_body = ("<CompleteMultipartUpload>%s</CompleteMultipartUpload>" % xml_parts).encode("utf-8")
        cst, crh, cbody = _request(
            cfg, "POST", bucket=bucket, key=key,
            params={"uploadId": upload_id},
            headers={"Content-Type": "application/xml"},
            body=comp_body, timeout=60.0,
        )
        if not (200 <= cst < 300):
            code, msg = _parse_xml_error(cst, cbody)
            raise S3Error(msg, cst, code)
        etag = (crh.get("etag") or "").strip('"')
        if not etag and cbody:
            try:
                cr = ET.fromstring(cbody)
                for el in cr.iter():
                    if _strip_ns(el.tag) == "ETag" and el.text:
                        etag = el.text.strip().strip('"')
                        break
            except ET.ParseError:
                pass
        return etag, total_bytes
    except BaseException:
        try:
            _request(cfg, "DELETE", bucket=bucket, key=key, params={"uploadId": upload_id}, timeout=15.0)
        except Exception:
            pass
        raise


def _read_exact(rfile, n):
    """Read up to n bytes from a stream, looping until n bytes or EOF."""
    chunks = []
    rem = n
    while rem > 0:
        b = rfile.read(min(rem, STREAM_CHUNK))
        if not b:
            break
        chunks.append(b)
        rem -= len(b)
    return b"".join(chunks)


def upload_stream(box, cid, bucket, key, rfile, length, content_type=""):
    """Stream an HTTP upload body directly to S3 (single PUT <=16MB, concurrent multipart >16MB)."""
    cfg = _resolve_conn(box, cid)
    _check_writable(cfg)
    key = str(key or "").lstrip("/")
    if not bucket or not key:
        raise ValueError("Missing bucket or key.")
    t0 = time.monotonic()
    rem = [int(length)]

    def read_chunk(sz):
        if rem[0] <= 0:
            return b""
        take = min(sz, rem[0])
        data = _read_exact(rfile, take)
        rem[0] -= len(data)
        return data

    if length <= MULTIPART_THRESHOLD:
        data = read_chunk(length)
        etag = _put_single(cfg, bucket, key, data, content_type)
        size = len(data)
    else:
        etag, size = _multipart_upload(cfg, bucket, key, read_chunk, content_type=content_type)

    invalidate_bucket(cid, bucket)
    _index_add(cid, bucket, key, size=size, mtime=int(time.time()), etag=etag)
    return {"ok": True, "bucket": bucket, "key": key, "size": size, "etag": etag, "ms": int((time.monotonic() - t0) * 1000)}


def put_text(box, cid, bucket, key, text, content_type=""):
    cfg = _resolve_conn(box, cid)
    _check_writable(cfg)
    key = str(key or "").lstrip("/")
    if not bucket or not key:
        raise ValueError("Missing bucket or key.")
    data = str(text if text is not None else "").encode("utf-8")
    ct = content_type or mimetypes.guess_type(key)[0] or "text/plain; charset=utf-8"
    t0 = time.monotonic()
    etag = _put_single(cfg, bucket, key, data, ct)
    invalidate_bucket(cid, bucket)
    _index_add(cid, bucket, key, size=len(data), mtime=int(time.time()), etag=etag)
    return {"ok": True, "bucket": bucket, "key": key, "size": len(data), "etag": etag, "ms": int((time.monotonic() - t0) * 1000)}


def mkdir(box, cid, bucket, prefix):
    cfg = _resolve_conn(box, cid)
    _check_writable(cfg)
    p = str(prefix or "").strip().lstrip("/")
    if not p:
        raise ValueError("Enter a folder name.")
    if not p.endswith("/"):
        p += "/"
    _put_single(cfg, bucket, p, b"", "application/x-directory")
    invalidate_bucket(cid, bucket)
    _index_add(cid, bucket, p, size=0, mtime=int(time.time()))
    return {"ok": True, "bucket": bucket, "prefix": p}


def _batch_delete_chunk(cfg, bucket, chunk):
    parts = ["<Object><Key>%s</Key></Object>" % _xml_escape(k) for k in chunk]
    xml_body = ('<Delete><Quiet>true</Quiet>%s</Delete>' % "".join(parts)).encode("utf-8")
    md5_b64 = base64.b64encode(hashlib.md5(xml_body).digest()).decode("ascii")
    st, _, body = _request(
        cfg, "POST", bucket=bucket, params={"delete": ""},
        headers={"Content-Type": "application/xml", "Content-MD5": md5_b64},
        body=xml_body, timeout=45.0,
    )
    if 200 <= st < 300:
        errs = []
        if body:
            try:
                root = ET.fromstring(body)
                for el in root.iter():
                    if _strip_ns(el.tag) == "Error":
                        k, msg = "", ""
                        for c in el:
                            t = _strip_ns(c.tag)
                            if t == "Key" and c.text:
                                k = c.text
                            elif t == "Message" and c.text:
                                msg = c.text
                        if k or msg:
                            errs.append("%s: %s" % (k, msg))
            except ET.ParseError:
                pass
        return len(chunk) - len(errs), errs
    # Fallback to individual DELETE if server doesn't support batch ?delete
    if st in (400, 405, 501):
        deleted, errs = 0, []
        for k in chunk:
            dst, _, dbody = _request(cfg, "DELETE", bucket=bucket, key=k, timeout=20.0)
            if 200 <= dst < 300 or dst == 404:
                deleted += 1
            else:
                _, msg = _parse_xml_error(dst, dbody)
                errs.append("%s: %s" % (k, msg))
        return deleted, errs
    code, msg = _parse_xml_error(st, body)
    raise S3Error(msg, st, code)


def _xml_escape(s):
    return str(s).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;").replace("'", "&apos;")


def delete_objects(box, cid, bucket, keys=None, prefixes=None):
    """Fast parallel batch delete for files and recursive folders (1000 keys/request)."""
    cfg = _resolve_conn(box, cid)
    _check_writable(cfg)
    t0 = time.monotonic()
    all_keys = list(dict.fromkeys(str(k) for k in (keys or []) if k))
    pref_list = [str(p) if str(p).endswith("/") else str(p) + "/" for p in (prefixes or []) if p]

    if pref_list:
        for p in pref_list:
            rows = _parallel_list_prefix(cfg, bucket, prefix=p, max_workers=8)
            all_keys.extend(r[0] for r in rows)
            all_keys.append(p)
        all_keys = list(dict.fromkeys(all_keys))

    if not all_keys:
        return {"ok": True, "deleted": 0, "errors": [], "ms": 0}

    chunks = [all_keys[i:i + 1000] for i in range(0, len(all_keys), 1000)]
    deleted = 0
    errors = []
    if len(chunks) == 1:
        deleted, errors = _batch_delete_chunk(cfg, bucket, chunks[0])
    else:
        with ThreadPoolExecutor(max_workers=min(8, len(chunks))) as ex:
            for d, errs in ex.map(lambda c: _batch_delete_chunk(cfg, bucket, c), chunks):
                deleted += d
                errors.extend(errs)

    invalidate_bucket(cid, bucket)
    _index_remove(cid, bucket, all_keys, pref_list)
    return {"ok": True, "deleted": deleted, "errors": errors[:20], "ms": int((time.monotonic() - t0) * 1000)}


def _copy_one_same_conn(cfg, src_bucket, src_key, dst_bucket, dst_key):
    copy_src = "/%s/%s" % (_uri_encode(src_bucket), _uri_encode(src_key.lstrip("/"), keep_slash=True))
    st, rh, body = _request(cfg, "PUT", bucket=dst_bucket, key=dst_key, headers={"x-amz-copy-source": copy_src}, timeout=120.0)
    if not (200 <= st < 300):
        code, msg = _parse_xml_error(st, body)
        raise S3Error(msg, st, code)
    # S3 can return HTTP 200 with an <Error> body on CopyObject failure
    if body and b"<Error>" in body:
        code, msg = _parse_xml_error(500, body)
        raise S3Error(msg, 500, code)
    return (rh.get("etag") or "").strip('"')


def _copy_one_cross_conn(src_cfg, src_bucket, src_key, dst_cfg, dst_bucket, dst_key, cancel_ev=None):
    st, rh, resp, release = _request(src_cfg, "GET", bucket=src_bucket, key=src_key, timeout=60.0, stream=True)
    ok = True
    try:
        if not (200 <= st < 300):
            body = resp.read()
            code, msg = _parse_xml_error(st, body)
            raise S3Error(msg, st, code)
        ct = rh.get("content-type") or mimetypes.guess_type(dst_key)[0] or "application/octet-stream"
        length = int(rh.get("content-length") or 0)
        if length <= MULTIPART_THRESHOLD:
            data = resp.read()
            etag = _put_single(dst_cfg, dst_bucket, dst_key, data, ct)
            return etag, len(data)
        etag, sz = _multipart_upload(dst_cfg, dst_bucket, dst_key, lambda n: _read_exact(resp, n), content_type=ct, cancel_ev=cancel_ev)
        return etag, sz
    except BaseException:
        ok = False
        raise
    finally:
        release(ok)


def _expand_items(cfg, bucket, items):
    """Expand [{key, dir}] into [(src_key, rel_dest_key, size)] pairs."""
    pairs = []
    for it in items:
        k = str(it.get("key") or "")
        is_dir = bool(it.get("dir")) or k.endswith("/")
        if not k:
            continue
        if is_dir:
            pref = k if k.endswith("/") else k + "/"
            folder_name = pref.rstrip("/").rsplit("/", 1)[-1]
            rows = _parallel_list_prefix(cfg, bucket, prefix=pref, max_workers=8)
            if not rows:
                pairs.append((pref, folder_name + "/", 0))
            else:
                for rk, sz, _, _ in rows:
                    rel = rk[len(pref):] if rk.startswith(pref) else rk
                    pairs.append((rk, folder_name + "/" + rel, sz))
        else:
            name = k.rsplit("/", 1)[-1]
            pairs.append((k, name, int(it.get("size") or 0)))
    return pairs


def copy_or_move(box, src_cid, src_bucket, items, dst_cid, dst_bucket, dst_prefix="", move=False, job_id=None):
    """Copy or move objects/folders within a bucket, across buckets, or across different S3 connections."""
    src_cfg = _resolve_conn(box, src_cid)
    dst_cfg = src_cfg if src_cid == dst_cid else _resolve_conn(box, dst_cid)
    _check_writable(dst_cfg)
    if move:
        _check_writable(src_cfg)
    t0 = time.monotonic()
    dst_prefix = str(dst_prefix or "").lstrip("/")
    if dst_prefix and not dst_prefix.endswith("/"):
        dst_prefix += "/"

    pairs = _expand_items(src_cfg, src_bucket, items)
    if not pairs:
        return {"ok": True, "count": 0, "errors": [], "ms": 0}

    same = (src_cid == dst_cid)
    cancel_ev = _job_cancel_ev(job_id) if job_id else None
    if job_id:
        _job_update(job_id, total=len(pairs), total_bytes=sum(p[2] for p in pairs))

    copied_src = []
    errors = []
    lock = threading.Lock()

    def do_one(pair):
        src_k, rel_dst, sz = pair
        dst_k = dst_prefix + rel_dst
        if cancel_ev and cancel_ev.is_set():
            return
        if same and src_bucket == dst_bucket and src_k == dst_k:
            return
        try:
            if same:
                etag = _copy_one_same_conn(src_cfg, src_bucket, src_k, dst_bucket, dst_k)
                actual_sz = sz
            else:
                etag, actual_sz = _copy_one_cross_conn(src_cfg, src_bucket, src_k, dst_cfg, dst_bucket, dst_k, cancel_ev=cancel_ev)
            with lock:
                copied_src.append(src_k)
            _index_add(dst_cid, dst_bucket, dst_k, size=actual_sz, mtime=int(time.time()), etag=etag)
            if job_id:
                _job_bump(job_id, items=1, bytes_done=actual_sz)
        except Exception as e:
            with lock:
                errors.append("%s: %s" % (src_k, e))
            if job_id:
                _job_bump(job_id, items=1, error="%s: %s" % (src_k, e))

    workers = min(12 if same else 6, max(1, len(pairs)))
    if workers == 1:
        do_one(pairs[0])
    else:
        with ThreadPoolExecutor(max_workers=workers) as ex:
            list(ex.map(do_one, pairs))

    if move and copied_src and not (cancel_ev and cancel_ev.is_set()):
        # Only delete keys that actually copied cleanly
        chunks = [copied_src[i:i + 1000] for i in range(0, len(copied_src), 1000)]
        with ThreadPoolExecutor(max_workers=min(8, len(chunks))) as ex:
            list(ex.map(lambda c: _batch_delete_chunk(src_cfg, src_bucket, c), chunks))
        invalidate_bucket(src_cid, src_bucket)
        _index_remove(src_cid, src_bucket, copied_src)

    invalidate_bucket(dst_cid, dst_bucket)
    return {"ok": len(errors) == 0, "count": len(copied_src), "errors": errors[:20], "ms": int((time.monotonic() - t0) * 1000)}


def rename_item(box, cid, bucket, key, new_name, is_dir=False):
    cfg = _resolve_conn(box, cid)
    _check_writable(cfg)
    key = str(key or "").lstrip("/")
    new_name = str(new_name or "").strip().strip("/")
    if not key or not new_name or "/" in new_name:
        raise ValueError("Enter a valid name without '/'.")
    is_dir = bool(is_dir) or key.endswith("/")
    t0 = time.monotonic()

    if not is_dir:
        parent = key.rsplit("/", 1)[0] + "/" if "/" in key else ""
        dst_key = parent + new_name
        if dst_key == key:
            return {"ok": True, "key": dst_key, "count": 0, "ms": 0}
        old_size = 0
        with _index_lock:
            ent = _indexes.get((cid, bucket))
        if ent:
            with ent["lock"]:
                for row in ent["keys"]:
                    if row[0] == key:
                        old_size = row[3]
                        break
        etag = _copy_one_same_conn(cfg, bucket, key, bucket, dst_key)
        _batch_delete_chunk(cfg, bucket, [key])
        invalidate_bucket(cid, bucket)
        _index_remove(cid, bucket, [key])
        _index_add(cid, bucket, dst_key, size=old_size, mtime=int(time.time()), etag=etag)
        return {"ok": True, "key": dst_key, "count": 1, "ms": int((time.monotonic() - t0) * 1000)}

    # Folder rename: parallel server-side copy + batch delete
    old_pref = key if key.endswith("/") else key + "/"
    parent = old_pref.rstrip("/").rsplit("/", 1)[0] + "/" if "/" in old_pref.rstrip("/") else ""
    new_pref = parent + new_name + "/"
    if new_pref == old_pref:
        return {"ok": True, "key": new_pref, "count": 0, "ms": 0}

    rows = _parallel_list_prefix(cfg, bucket, prefix=old_pref, max_workers=8)
    keys = [r[0] for r in rows]
    if not keys:
        _put_single(cfg, bucket, new_pref, b"", "application/x-directory")
        _batch_delete_chunk(cfg, bucket, [old_pref])
        invalidate_bucket(cid, bucket)
        _index_remove(cid, bucket, [old_pref], [old_pref])
        _index_add(cid, bucket, new_pref)
        return {"ok": True, "key": new_pref, "count": 1, "ms": int((time.monotonic() - t0) * 1000)}

    copied = []
    errors = []
    lock = threading.Lock()

    def cp(row):
        rk, sz, mt, _ = row
        dk = new_pref + rk[len(old_pref):]
        try:
            et = _copy_one_same_conn(cfg, bucket, rk, bucket, dk)
            with lock:
                copied.append(rk)
            _index_add(cid, bucket, dk, size=sz, mtime=mt, etag=et)
        except Exception as e:
            with lock:
                errors.append("%s: %s" % (rk, e))

    with ThreadPoolExecutor(max_workers=min(12, len(rows))) as ex:
        list(ex.map(cp, rows))

    if copied and not errors:
        chunks = [copied[i:i + 1000] for i in range(0, len(copied), 1000)]
        with ThreadPoolExecutor(max_workers=min(8, len(chunks))) as ex:
            list(ex.map(lambda c: _batch_delete_chunk(cfg, bucket, c), chunks))
        _index_remove(cid, bucket, copied, [old_pref])

    invalidate_bucket(cid, bucket)
    return {"ok": len(errors) == 0, "key": new_pref, "count": len(copied), "errors": errors[:10], "ms": int((time.monotonic() - t0) * 1000)}


def presign_url(box, cid, bucket, key, method="GET", expires=3600):
    """Generate an AWS SigV4 presigned URL (pure local crypto, 0ms)."""
    cfg = _resolve_conn(box, cid)
    method = str(method or "GET").upper()
    if method not in ("GET", "PUT"):
        raise ValueError("Presigned URL method must be GET or PUT.")
    if method == "PUT":
        _check_writable(cfg)
    expires = max(60, min(7 * 86400, int(expires or 3600)))
    scheme, connect_host, port, host_hdr, canonical_uri = _target_parts(cfg, bucket, key)

    if cfg.get("anonymous") or not (cfg.get("access_key") and cfg.get("secret_key")):
        return {"ok": True, "url": "%s://%s%s" % (scheme, host_hdr, canonical_uri), "expires": expires, "anonymous": True}

    now = datetime.datetime.now(datetime.timezone.utc)
    amz_date = now.strftime("%Y%m%dT%H%M%SZ")
    date_stamp = now.strftime("%Y%m%d")
    region = cfg.get("region") or "us-east-1"
    scope = "%s/%s/s3/aws4_request" % (date_stamp, region)

    params = {
        "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
        "X-Amz-Credential": "%s/%s" % (cfg["access_key"], scope),
        "X-Amz-Date": amz_date,
        "X-Amz-Expires": str(expires),
        "X-Amz-SignedHeaders": "host",
    }
    if cfg.get("session_token"):
        params["X-Amz-Security-Token"] = cfg["session_token"]

    query_str = _canonical_query(params)
    canonical_request = "\n".join((
        method,
        canonical_uri,
        query_str,
        "host:%s\n" % host_hdr,
        "host",
        "UNSIGNED-PAYLOAD",
    ))
    string_to_sign = "\n".join((
        "AWS4-HMAC-SHA256",
        amz_date,
        scope,
        hashlib.sha256(canonical_request.encode("utf-8")).hexdigest(),
    ))
    sig = hmac.new(_signing_key(cfg["secret_key"], date_stamp, region), string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()
    url = "%s://%s%s?%s&X-Amz-Signature=%s" % (scheme, host_hdr, canonical_uri, query_str, sig)
    return {"ok": True, "url": url, "expires": expires, "expires_at": int(time.time()) + expires}


def folder_stats(box, cid, bucket, prefix=""):
    """Compute total objects and bytes under a bucket/prefix using parallel fan-out."""
    cfg = _resolve_conn(box, cid)
    t0 = time.monotonic()
    total_objs = [0]
    total_bytes = [0]
    lock = threading.Lock()

    def on_batch(rows):
        n = len(rows)
        b = sum(r[1] for r in rows)
        with lock:
            total_objs[0] += n
            total_bytes[0] += b

    _parallel_list_prefix(cfg, bucket, prefix=str(prefix or ""), max_workers=12, on_batch=on_batch)
    return {
        "ok": True,
        "bucket": bucket,
        "prefix": prefix,
        "objects": total_objs[0],
        "bytes": total_bytes[0],
        "ms": int((time.monotonic() - t0) * 1000),
    }


def build_zip(box, cid, bucket, items):
    """Download selected files/folders in parallel into a temp .zip file for browser download."""
    cfg = _resolve_conn(box, cid)
    pairs = _expand_items(cfg, bucket, items)
    if not pairs:
        raise ValueError("Nothing selected to download.")
    fd, tmp = tempfile.mkstemp(prefix="aihub-s3-", suffix=".zip")
    os.close(fd)
    zlock = threading.Lock()
    try:
        with zipfile.ZipFile(tmp, "w", compression=zipfile.ZIP_DEFLATED, allowZip64=True) as zf:
            def fetch(pair):
                src_k, rel_dst, _ = pair
                if src_k.endswith("/"):
                    return
                st, _, data = _request(cfg, "GET", bucket=bucket, key=src_k, timeout=120.0)
                if 200 <= st < 300:
                    with zlock:
                        zf.writestr(rel_dst, data)

            with ThreadPoolExecutor(max_workers=min(8, max(1, len(pairs)))) as ex:
                list(ex.map(fetch, pairs))
        name = (items[0].get("key", "").rstrip("/").rsplit("/", 1)[-1] or bucket) + ".zip" if len(items) == 1 else bucket + "-files.zip"
        return tmp, name
    except BaseException:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise


# ------------------------------------------------------------------ background transfer jobs (local <-> S3 & bulk copy/move)

def _new_job(kind, label, total=0, total_bytes=0):
    jid = uuid.uuid4().hex[:10]
    ev = threading.Event()
    job = {
        "id": jid,
        "kind": kind,
        "label": label,
        "state": "running",
        "done": 0,
        "total": total,
        "bytes_done": 0,
        "total_bytes": total_bytes,
        "errors": [],
        "started": time.time(),
        "ended": 0,
        "_cancel": ev,
    }
    with _job_lock:
        if len(_jobs) > 40:
            old = sorted((j for j in _jobs.values() if j["state"] != "running"), key=lambda x: x["started"])
            for j in old[:15]:
                _jobs.pop(j["id"], None)
        _jobs[jid] = job
    return jid, ev


def _job_cancel_ev(jid):
    with _job_lock:
        j = _jobs.get(jid)
        return j["_cancel"] if j else None


def _job_update(jid, **kw):
    with _job_lock:
        j = _jobs.get(jid)
        if j:
            j.update(kw)


def _job_bump(jid, items=0, bytes_done=0, error=None):
    with _job_lock:
        j = _jobs.get(jid)
        if not j:
            return
        j["done"] += items
        j["bytes_done"] += bytes_done
        if error and len(j["errors"]) < 20:
            j["errors"].append(str(error))


def _job_public(j):
    now = j["ended"] or time.time()
    elapsed = max(0.05, now - j["started"])
    return {
        "id": j["id"],
        "kind": j["kind"],
        "label": j["label"],
        "state": j["state"],
        "done": j["done"],
        "total": j["total"],
        "bytes_done": j["bytes_done"],
        "total_bytes": j["total_bytes"],
        "bps": int(j["bytes_done"] / elapsed),
        "errors": list(j["errors"]),
        "started": j["started"],
        "ended": j["ended"],
    }


def list_jobs():
    with _job_lock:
        arr = sorted(_jobs.values(), key=lambda x: x["started"], reverse=True)[:25]
        return [_job_public(j) for j in arr]


def cancel_job(jid):
    with _job_lock:
        j = _jobs.get(jid)
        if not j:
            return False
        j["_cancel"].set()
        if j["state"] == "running":
            j["state"] = "cancelled"
            j["ended"] = time.time()
        return True


def start_copy_job(box, src_cid, src_bucket, items, dst_cid, dst_bucket, dst_prefix="", move=False):
    label = "%s %d item%s -> %s/%s" % ("Move" if move else "Copy", len(items), "" if len(items) == 1 else "s", dst_bucket, dst_prefix)
    jid, ev = _new_job("move" if move else "copy", label, total=len(items))

    def run():
        try:
            res = copy_or_move(box, src_cid, src_bucket, items, dst_cid, dst_bucket, dst_prefix=dst_prefix, move=move, job_id=jid)
            _job_update(jid, state="cancelled" if ev.is_set() else ("done" if res["ok"] else "error"), ended=time.time())
        except Exception as e:
            _job_bump(jid, error=str(e))
            _job_update(jid, state="error", ended=time.time())

    threading.Thread(target=run, name="s3-copy-" + jid, daemon=True).start()
    return _job_public(_jobs[jid])


def start_local_upload(box, cid, bucket, prefix, local_paths):
    """High-speed parallel direct disk -> S3 upload job (bypasses browser HTTP completely)."""
    cfg = _resolve_conn(box, cid)
    _check_writable(cfg)
    prefix = str(prefix or "").lstrip("/")
    if prefix and not prefix.endswith("/"):
        prefix += "/"

    files = []
    for raw in (local_paths or []):
        p = os.path.realpath(os.path.expanduser(str(raw or "").strip()))
        if not os.path.exists(p):
            raise ValueError("Path not found: %s" % p)
        if os.path.isfile(p):
            files.append((p, prefix + os.path.basename(p), os.path.getsize(p)))
        elif os.path.isdir(p):
            base = os.path.basename(p.rstrip(os.sep))
            for root, _, fnames in os.walk(p):
                for fn in fnames:
                    fp = os.path.join(root, fn)
                    rel = os.path.relpath(fp, p).replace(os.sep, "/")
                    try:
                        sz = os.path.getsize(fp)
                    except OSError:
                        continue
                    files.append((fp, prefix + base + "/" + rel, sz))

    if not files:
        raise ValueError("No files found to upload.")

    total_bytes = sum(f[2] for f in files)
    label = "Upload %d local file%s -> %s/%s" % (len(files), "" if len(files) == 1 else "s", bucket, prefix)
    jid, ev = _new_job("upload", label, total=len(files), total_bytes=total_bytes)

    def run():
        try:
            def up_one(item):
                fp, key, sz = item
                if ev.is_set():
                    return
                try:
                    ct = mimetypes.guess_type(fp)[0] or "application/octet-stream"
                    with open(fp, "rb") as f:
                        if sz <= MULTIPART_THRESHOLD:
                            data = f.read()
                            etag = _put_single(cfg, bucket, key, data, ct)
                            _job_bump(jid, items=1, bytes_done=len(data))
                        else:
                            etag, _ = _multipart_upload(
                                cfg, bucket, key, lambda n: f.read(n),
                                content_type=ct,
                                on_progress=lambda n: _job_bump(jid, bytes_done=n),
                                cancel_ev=ev,
                            )
                            _job_bump(jid, items=1)
                    _index_add(cid, bucket, key, size=sz, mtime=int(time.time()), etag=etag)
                except Exception as e:
                    _job_bump(jid, items=1, error="%s: %s" % (os.path.basename(fp), e))

            with ThreadPoolExecutor(max_workers=min(12, max(1, len(files)))) as ex:
                list(ex.map(up_one, files))
            invalidate_bucket(cid, bucket)
            st = "cancelled" if ev.is_set() else ("error" if _jobs[jid]["errors"] else "done")
            _job_update(jid, state=st, ended=time.time())
        except Exception as e:
            _job_bump(jid, error=str(e))
            _job_update(jid, state="error", ended=time.time())

    threading.Thread(target=run, name="s3-up-" + jid, daemon=True).start()
    return _job_public(_jobs[jid])


def start_local_download(box, cid, bucket, items, local_dir):
    """High-speed parallel direct S3 -> local disk download job."""
    cfg = _resolve_conn(box, cid)
    target_dir = os.path.realpath(os.path.expanduser(str(local_dir or "").strip()))
    if not os.path.isdir(target_dir):
        raise ValueError("Destination folder does not exist: %s" % target_dir)
    label = "Download %d item%s -> %s" % (len(items), "" if len(items) == 1 else "s", os.path.basename(target_dir) or target_dir)
    jid, ev = _new_job("download", label, total=len(items))

    def run():
        try:
            pairs = _expand_items(cfg, bucket, items)
            file_pairs = [p for p in pairs if not p[0].endswith("/")]
            _job_update(jid, total=len(file_pairs), total_bytes=sum(p[2] for p in file_pairs))

            def dl_one(pair):
                src_k, rel_dst, _ = pair
                if ev.is_set():
                    return
                safe_rel = os.path.normpath(rel_dst).lstrip(os.sep)
                dest = os.path.abspath(os.path.join(target_dir, safe_rel))
                try:
                    if os.path.commonpath([target_dir, dest]) != target_dir:
                        _job_bump(jid, items=1, error="Skipped unsafe path: %s" % rel_dst)
                        return
                except ValueError:
                    _job_bump(jid, items=1, error="Skipped unsafe path: %s" % rel_dst)
                    return
                os.makedirs(os.path.dirname(dest), exist_ok=True)
                st, _, resp, release = _request(cfg, "GET", bucket=bucket, key=src_k, timeout=120.0, stream=True)
                ok = True
                try:
                    if not (200 <= st < 300):
                        body = resp.read()
                        _, msg = _parse_xml_error(st, body)
                        raise S3Error(msg, st)
                    tmp_dest = dest + ".s3part"
                    with open(tmp_dest, "wb") as f:
                        while True:
                            if ev.is_set():
                                ok = False
                                break
                            chunk = resp.read(STREAM_CHUNK)
                            if not chunk:
                                break
                            f.write(chunk)
                            _job_bump(jid, bytes_done=len(chunk))
                    if ok:
                        os.replace(tmp_dest, dest)
                        _job_bump(jid, items=1)
                    else:
                        try:
                            os.remove(tmp_dest)
                        except OSError:
                            pass
                except Exception as e:
                    ok = False
                    _job_bump(jid, items=1, error="%s: %s" % (src_k, e))
                finally:
                    release(ok)

            with ThreadPoolExecutor(max_workers=min(12, max(1, len(file_pairs)))) as ex:
                list(ex.map(dl_one, file_pairs))
            st = "cancelled" if ev.is_set() else ("error" if _jobs[jid]["errors"] else "done")
            _job_update(jid, state=st, ended=time.time())
        except Exception as e:
            _job_bump(jid, error=str(e))
            _job_update(jid, state="error", ended=time.time())

    threading.Thread(target=run, name="s3-dl-" + jid, daemon=True).start()
    return _job_public(_jobs[jid])


# ------------------------------------------------------------------ Fast Finder & parallel key index

def _ensure_index(box, cid, bucket, force=False):
    """Ensure a background parallel key index exists for (cid, bucket); returns entry immediately."""
    k = (cid, bucket)
    now = time.time()
    with _index_lock:
        ent = _indexes.get(k)
        if ent and not force and (ent["building"] or (ent["done"] and now - ent["built_at"] < INDEX_TTL)):
            return ent
        ent = {
            "cid": cid,
            "bucket": bucket,
            "keys": [],         # [(key, base_lower, key_lower, size, mtime, etag)]
            "dirs": set(),      # {"a/", "a/b/"}
            "built_at": 0.0,
            "building": True,
            "done": False,
            "truncated": False,
            "count": 0,
            "cap": INDEX_CAP,
            "error": "",
            "lock": threading.Lock(),
            "cancel": threading.Event(),
        }
        old = _indexes.get(k)
        if old:
            old["cancel"].set()
        _indexes[k] = ent

    def build():
        try:
            cfg = _resolve_conn(box, cid)

            def on_batch(rows):
                if ent["cancel"].is_set():
                    return
                new_rows = []
                new_dirs = set()
                for rk, sz, mt, etag in rows:
                    if rk.endswith("/") and sz == 0:
                        new_dirs.add(rk)
                        continue
                    kl = rk.lower()
                    base = rk.rsplit("/", 1)[-1].lower()
                    new_rows.append((rk, base, kl, sz, mt, etag))
                    if "/" in rk:
                        parts = rk.split("/")[:-1]
                        acc = ""
                        for p in parts:
                            acc += p + "/"
                            new_dirs.add(acc)
                with ent["lock"]:
                    rem = ent["cap"] - len(ent["keys"])
                    if rem <= 0:
                        ent["truncated"] = True
                        ent["cancel"].set()
                        return
                    if len(new_rows) > rem:
                        new_rows = new_rows[:rem]
                        ent["truncated"] = True
                        ent["cancel"].set()
                    ent["keys"].extend(new_rows)
                    ent["dirs"].update(new_dirs)
                    ent["count"] = len(ent["keys"])

            _parallel_list_prefix(cfg, bucket, prefix="", max_workers=12, on_batch=on_batch, cancel_ev=ent["cancel"])
            with ent["lock"]:
                ent["done"] = True
                ent["built_at"] = time.time()
        except Exception as e:
            with ent["lock"]:
                ent["error"] = str(e)
        finally:
            with ent["lock"]:
                ent["building"] = False

    threading.Thread(target=build, name="s3-idx-%s-%s" % (cid, bucket[:12]), daemon=True).start()
    return ent


def index_status(box, cid, bucket, refresh=False):
    ent = _ensure_index(box, cid, bucket, force=bool(refresh))
    with ent["lock"]:
        return {
            "ok": True,
            "bucket": bucket,
            "count": ent["count"],
            "dirs": len(ent["dirs"]),
            "building": ent["building"],
            "done": ent["done"],
            "truncated": ent["truncated"],
            "built_at": ent["built_at"],
            "error": ent["error"],
        }


_SIZE_RE = re.compile(r"^([<>]=?)(\d+(?:\.\d+)?)(b|kb|k|mb|m|gb|g|tb|t)?$", re.I)
_SIZE_UNIT = {"": 1, "b": 1, "k": 1024, "kb": 1024, "m": 1024 ** 2, "mb": 1024 ** 2, "g": 1024 ** 3, "gb": 1024 ** 3, "t": 1024 ** 4, "tb": 1024 ** 4}


def _parse_find_query(raw_q):
    """Parse finder query into tokens, globs, ext filter, size predicates, and kind filter."""
    tokens, globs, exts, size_ops = [], [], [], []
    kind = ""       # "" | "dir" | "file"
    for part in str(raw_q or "").strip().split():
        low = part.lower()
        if low.startswith("ext:") and len(low) > 4:
            e = low[4:]
            exts.append(e if e.startswith(".") else "." + e)
            continue
        if low in ("type:dir", "type:folder", "is:dir", "is:folder"):
            kind = "dir"
            continue
        if low in ("type:file", "is:file"):
            kind = "file"
            continue
        sm = _SIZE_RE.match(low)
        if sm:
            op, val, unit = sm.group(1), float(sm.group(2)), (sm.group(3) or "").lower()
            size_ops.append((op, int(val * _SIZE_UNIT.get(unit, 1))))
            continue
        if "*" in low or "?" in low:
            globs.append(low)
        else:
            tokens.append(low)
    return tokens, globs, exts, size_ops, kind


def _size_ok(sz, ops):
    for op, target in ops:
        if op == ">" and not (sz > target):
            return False
        if op == ">=" and not (sz >= target):
            return False
        if op == "<" and not (sz < target):
            return False
        if op == "<=" and not (sz <= target):
            return False
    return True


def _score_match(key_l, base_l, tokens, globs, exts):
    if exts and not any(base_l.endswith(e) for e in exts):
        return -1
    for g in globs:
        if not (fnmatch.fnmatchcase(base_l, g) or fnmatch.fnmatchcase(key_l, g)):
            return -1
    score = 100
    for t in tokens:
        bi = base_l.find(t)
        if bi >= 0:
            if base_l == t:
                score += 120
            elif bi == 0:
                score += 70
            else:
                score += 40
        else:
            ki = key_l.find(t)
            if ki >= 0:
                score += 15 if ki == 0 else 8
            else:
                return -1
    # Prefer shallower paths on tie
    return score - min(30, key_l.count("/") * 2)


def find_objects(box, cid, bucket="", prefix="", q="", scope="bucket", limit=200, refresh=False):
    """Ultra-fast ranked search across prefix, bucket, all buckets of connection, or ALL connections."""
    t0 = time.monotonic()
    limit = max(1, min(500, int(limit or 200)))
    tokens, globs, exts, size_ops, kind = _parse_find_query(q)
    if not (tokens or globs or exts or size_ops or kind):
        return {"ok": True, "items": [], "total_matched": 0, "indexed": 0, "indexing": False, "ms": 0}

    # Resolve target (conn_id, conn_name, bucket) list based on scope
    if scope in ("prefix", "bucket") and not bucket:
        scope = "conn"
    targets = []
    if scope == "all":
        for c in connections():
            try:
                bs = list_buckets(box, c["id"]).get("buckets") or []
                for b in bs[:30]:
                    targets.append((c["id"], c["name"], b["name"]))
            except Exception:
                pass
    elif scope == "conn":
        c = get(cid)
        cname = c["name"] if c else cid
        try:
            bs = list_buckets(box, cid).get("buckets") or []
            for b in bs[:50]:
                targets.append((cid, cname, b["name"]))
        except Exception:
            if bucket:
                targets.append((cid, cname, bucket))
    else:
        c = get(cid)
        cname = c["name"] if c else cid
        if bucket:
            targets.append((cid, cname, bucket))

    pref_filter = str(prefix or "").lower() if scope == "prefix" and prefix else ""
    hits = []
    total_matched = 0
    indexed_total = 0
    any_building = False
    any_truncated = False

    entries = []
    for t_cid, t_cname, t_bucket in targets:
        ent = _ensure_index(box, t_cid, t_bucket, force=bool(refresh))
        entries.append((t_cid, t_cname, t_bucket, ent))

    # Give a brand-new index a brief 120ms head start so small/medium buckets answer completely on the first call!
    if any(e[3]["building"] and e[3]["count"] == 0 for e in entries):
        deadline = time.monotonic() + 0.14
        while time.monotonic() < deadline and any(e[3]["building"] and e[3]["count"] == 0 for e in entries):
            time.sleep(0.015)

    for t_cid, t_cname, t_bucket, ent in entries:
        with ent["lock"]:
            keys_snap = list(ent["keys"])
            dirs_snap = list(ent["dirs"]) if kind != "file" and not size_ops and not exts else []
            indexed_total += ent["count"]
            if ent["building"]:
                any_building = True
            if ent["truncated"]:
                any_truncated = True

        if kind != "file" and dirs_snap:
            for dk in dirs_snap:
                dkl = dk.lower()
                if pref_filter and not dkl.startswith(pref_filter):
                    continue
                base = dk.rstrip("/").rsplit("/", 1)[-1].lower()
                sc = _score_match(dkl, base, tokens, globs, [])
                if sc >= 0:
                    total_matched += 1
                    hits.append((sc + 5, {
                        "conn_id": t_cid, "conn_name": t_cname, "bucket": t_bucket,
                        "key": dk, "name": dk.rstrip("/").rsplit("/", 1)[-1],
                        "dir": True, "size": 0, "mtime": 0,
                    }))

        if kind != "dir":
            for rk, base_l, key_l, sz, mt, etag in keys_snap:
                if pref_filter and not key_l.startswith(pref_filter):
                    continue
                if size_ops and not _size_ok(sz, size_ops):
                    continue
                sc = _score_match(key_l, base_l, tokens, globs, exts)
                if sc >= 0:
                    total_matched += 1
                    hits.append((sc, {
                        "conn_id": t_cid, "conn_name": t_cname, "bucket": t_bucket,
                        "key": rk, "name": rk.rsplit("/", 1)[-1],
                        "dir": False, "size": sz, "mtime": mt, "etag": etag,
                    }))

    hits.sort(key=lambda x: (-x[0], x[1]["key"]))
    items = [h[1] for h in hits[:limit]]
    return {
        "ok": True,
        "items": items,
        "total_matched": total_matched,
        "indexed": indexed_total,
        "indexing": any_building,
        "truncated": any_truncated or total_matched > limit,
        "ms": int((time.monotonic() - t0) * 1000),
    }
