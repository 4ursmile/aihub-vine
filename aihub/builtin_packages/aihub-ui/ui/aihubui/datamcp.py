#!/usr/bin/env python3
"""The user's Data Studio connections as MCP tools for the UI's Claude Code chats (stdio, newline-delimited JSON-RPC). Stdlib only.

A chat asking for data used to hunt for it first (run sqlcli.py connections, then schema, then query, each a Bash call that may wait for a
permission). With this server the connections are tools the model calls directly: the saved connection names are in the tool
descriptions, `query` runs read-only SQL (or mongo-shell statements) at once and returns the rows. Everything goes through the running
AI Hub UI (127.0.0.1, sqlcli.call), so credentials never leave it and the same read-only / data-layer rules apply as in Data Studio."""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import sqlcli  # noqa: E402  (stdlib-only helper next to this file)

PROTOCOL = "2025-06-18"


def _call(method, path, body=None):
    """sqlcli.call without its sys.exit: -> (result, error text)."""
    try:
        return sqlcli.call(method, path, body), ""
    except SystemExit as e:
        return None, str(e.code if e.code is not None else "failed")


def _conns():
    r, err = _call("GET", "sql/connections")
    return (r or {}).get("connections") or [], err


def tools():
    cs, err = _conns()
    if err:
        listing = " (The connection list is not available now: call `connections`.)"
    elif not cs:
        listing = " No connections are saved yet (the user adds one in Data Studio)."
    elif cs:
        names = "; ".join("%s (%s%s)" % (c.get("name"), c.get("driver"), ", read-only" if c.get("readonly") else "") for c in cs[:40])
        listing = " Saved connections: %s." % names
    conn = {"type": "string", "description": "Connection name (or id) as listed."}
    return [
        {"name": "query", "description": "Run a READ-ONLY SQL statement (mongo-shell for MongoDB) on one of the user's Data Studio databases and get the rows "
                                          "back as a table. Use this directly for any data question; check the schema first when unsure of a table or column." + listing,
         "inputSchema": {"type": "object", "properties": {"conn": conn, "sql": {"type": "string", "description": "The statement."},
                                                          "limit": {"type": "integer", "description": "Max rows (default 50, max 1000)."}},
                         "required": ["conn", "sql"]}},
        {"name": "schema", "description": "Tables and columns of the user's databases (all of them when conn is left out); with table, that table's columns in full." + listing,
         "inputSchema": {"type": "object", "properties": {"conn": conn, "table": {"type": "string", "description": "One table name (optional)."}}}},
        {"name": "connections", "description": "List the saved Data Studio connections (name, id, driver, read-only).",
         "inputSchema": {"type": "object", "properties": {}}},
    ]


def run(name, a):
    """-> (text, is_error)."""
    a = a if isinstance(a, dict) else {}
    if name == "connections":
        cs, err = _conns()
        if err:
            return err, True
        return ("\n".join("%s  id=%s  %s%s" % (c["name"], c["id"], c["driver"], "  read-only" if c.get("readonly") else "") for c in cs)
                or "No connections are saved yet. The user adds one in Data Studio (Connections tab)."), False
    if name == "schema":
        conn = str(a.get("conn") or "").strip()
        r, err = _call("POST", "sql/ai/context", {"conns": [conn] if conn else None, "table": str(a.get("table") or "")})
        return (err, True) if err else (str((r or {}).get("text") or ""), False)
    if name == "query":
        conn, sql = str(a.get("conn") or "").strip(), str(a.get("sql") or "").strip()
        if not conn or not sql:
            return "conn and sql are required", True
        try:
            limit = max(1, min(int(a.get("limit") or 50), 1000))
        except (TypeError, ValueError):
            limit = 50
        r, err = _call("POST", "sql/ai/query", {"conn": conn, "sql": sql, "limit": limit})
        if err:
            return err, True
        return str(r.get("text") or ""), not r.get("ok")
    return "unknown tool %s" % name, True


def handle(m):
    """One JSON-RPC message -> the reply object, or None for a notification."""
    mid, method, p = m.get("id"), m.get("method"), m.get("params") or {}
    if mid is None:
        return None
    if method == "initialize":
        res = {"protocolVersion": p.get("protocolVersion") or PROTOCOL, "capabilities": {"tools": {}},
               "serverInfo": {"name": "aihub-data", "version": "1"}}
    elif method == "tools/list":
        res = {"tools": tools()}
    elif method == "tools/call":
        try:
            text, bad = run(p.get("name"), p.get("arguments"))
        except Exception as e:                                       # a tool error goes to the model, never kills the server
            text, bad = "%s: %s" % (type(e).__name__, e), True
        res = {"content": [{"type": "text", "text": text[:60000]}], "isError": bool(bad)}
    elif method == "ping":
        res = {}
    else:
        return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": "method not found: %s" % method}}
    return {"jsonrpc": "2.0", "id": mid, "result": res}


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            m = json.loads(line)
        except ValueError:
            continue
        out = handle(m) if isinstance(m, dict) else None
        if out is not None:
            sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    main()
