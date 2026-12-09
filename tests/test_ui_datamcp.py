"""aihub-ui: the Data Studio connections are MCP tools in every Claude chat (aihubui/datamcp.py), so a data question goes straight to
`query` instead of hunting for the connection through sqlcli.py calls."""
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "aihub", "builtin_packages", "aihub-ui", "ui"))
from aihubui import chat, datamcp  # noqa: E402

CONNS = {"connections": [{"name": "Sales", "id": "c1", "driver": "postgres", "readonly": True}, {"name": "Ops", "id": "c2", "driver": "sqlite"}]}


def fake_call(method, path, body=None):
    if path == "sql/connections":
        return CONNS
    if path == "sql/ai/query":
        if body["conn"] == "Nope":
            raise SystemExit("no such connection: Nope")
        return {"ok": True, "text": "n\n42\n(1 row, 3 ms, connection %s) limit=%d" % (body["conn"], body["limit"])}
    if path == "sql/ai/context":
        return {"text": "schema of %s table=%s" % (body["conns"], body["table"])}
    raise AssertionError(path)


def rpc(mid, method, params=None):
    return datamcp.handle({"jsonrpc": "2.0", "id": mid, "method": method, "params": params or {}})


class DataMcp(unittest.TestCase):
    def setUp(self):
        p = mock.patch.object(datamcp.sqlcli, "call", side_effect=fake_call)
        p.start()
        self.addCleanup(p.stop)

    def test_initialize_and_notifications(self):
        r = rpc(1, "initialize", {"protocolVersion": "2025-03-26"})["result"]
        self.assertEqual(r["protocolVersion"], "2025-03-26")
        self.assertIn("tools", r["capabilities"])
        self.assertIsNone(datamcp.handle({"jsonrpc": "2.0", "method": "notifications/initialized"}))
        self.assertIn("error", rpc(2, "resources/list"))

    def test_tool_descriptions_name_the_connections(self):
        tools = {t["name"]: t for t in rpc(1, "tools/list")["result"]["tools"]}
        self.assertEqual(set(tools), {"query", "schema", "connections"})
        self.assertIn("Sales (postgres, read-only)", tools["query"]["description"])
        self.assertIn("Ops (sqlite)", tools["query"]["description"])
        self.assertEqual(tools["query"]["inputSchema"]["required"], ["conn", "sql"])

    def test_query_returns_rows_and_clamps_limit(self):
        r = rpc(3, "tools/call", {"name": "query", "arguments": {"conn": "Sales", "sql": "SELECT 42 AS n", "limit": 99999}})["result"]
        self.assertFalse(r["isError"])
        self.assertIn("42", r["content"][0]["text"])
        self.assertIn("limit=1000", r["content"][0]["text"])

    def test_errors_go_to_the_model(self):
        r = rpc(4, "tools/call", {"name": "query", "arguments": {"conn": "Nope", "sql": "SELECT 1"}})["result"]
        self.assertTrue(r["isError"])
        self.assertIn("no such connection", r["content"][0]["text"])
        self.assertTrue(rpc(5, "tools/call", {"name": "query", "arguments": {"conn": "Sales"}})["result"]["isError"])
        self.assertTrue(rpc(6, "tools/call", {"name": "bogus", "arguments": {}})["result"]["isError"])

    def test_schema_and_connections(self):
        r = rpc(7, "tools/call", {"name": "schema", "arguments": {"conn": "Ops", "table": "t"}})["result"]
        self.assertIn("['Ops'] table=t", r["content"][0]["text"])
        r = rpc(8, "tools/call", {"name": "connections", "arguments": {}})["result"]
        self.assertIn("Sales  id=c1  postgres  read-only", r["content"][0]["text"])

    def test_ui_down_is_reported_not_fatal(self):
        with mock.patch.object(datamcp.sqlcli, "call", side_effect=SystemExit("The AI Hub UI is not running")):
            tools = rpc(1, "tools/list")["result"]["tools"]
            self.assertIn("not available now", tools[0]["description"])
            self.assertTrue(rpc(2, "tools/call", {"name": "connections", "arguments": {}})["result"]["isError"])


class ChatGetsTheDataTools(unittest.TestCase):
    def test_mcp_config_always_has_the_data_server(self):
        d = tempfile.mkdtemp()
        with mock.patch.object(chat, "_claude_json", return_value={}), mock.patch.object(chat.store, "ui_mcp", return_value={}), \
                mock.patch.object(chat.store, "ui_dir", side_effect=lambda *a: os.path.join(d, *a)):
            path = chat.mcp_config()
        with open(path, encoding="utf-8") as f:
            srv = json.load(f)["mcpServers"][chat.DATA_MCP]
        self.assertEqual(srv["command"], sys.executable)
        self.assertTrue(srv["args"][0].endswith("datamcp.py") and os.path.exists(srv["args"][0]))


if __name__ == "__main__":
    unittest.main()
