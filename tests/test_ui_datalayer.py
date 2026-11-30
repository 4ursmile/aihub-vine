"""AI Suite data layer (aihubui/datalayer.py): rules, the SQL rewrite that enforces them (run for real on SQLite), attempts to get around it,
dialect quoting, the catalog sheet, and filtered schema listings. Stdlib only."""
import hashlib
import os
import sqlite3
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "aihub", "builtin_packages", "aihub-ui", "ui"))
from aihubui import datalayer as D  # noqa: E402

LAYER = {"default": "allow", "rules": [
    {"table": "secrets", "access": "deny"},
    {"table": "customers", "column": "ssn", "access": "mask", "mask": "last4"},
    {"table": "customers", "column": "email", "access": "mask", "mask": "hash"},
    {"table": "customers", "column": "note", "access": "deny"},
    {"table": "customers", "access": "allow", "where": "region = {user}"},
]}


class Db:
    def __init__(self):
        self.c = sqlite3.connect(":memory:")
        self.c.executescript("""
            create table customers(id integer primary key, name text, ssn text, email text, note text, region text);
            insert into customers values (1, 'Ann', '111-22-3333', 'ann@x.io', 'vip', 'EU'), (2, 'Bob', '444-55-6666', 'bob@y.io', 'late payer', 'US');
            create table orders(id integer, customer_id integer, amount real);
            insert into orders values (1, 1, 10.5), (2, 2, 20);
            create table secrets(k text, v text); insert into secrets values ('key', 'top secret');""")
        self.c.create_function("aihub_md5", 1, lambda v: None if v is None else hashlib.md5(("salt" + str(v)).encode()).hexdigest())

    def cols(self, cat, sch, tbl):
        if cat or sch.lower() != "main":
            return None
        return [r[1] for r in self.c.execute("pragma table_info(\"%s\")" % tbl.replace('"', '""'))] or None

    def ctx(self, user="EU", **k):
        return dict({"default_schema": "main", "columns_of": self.cols, "user": user, "salt": "salt"}, **k)

    def run(self, sql, layer=LAYER, user="EU", **k):
        out = D.secure_script(sql, "sqlite", layer, self.ctx(user, **k))
        return [self.c.execute(s).fetchall() for s in out]


class Rules(unittest.TestCase):
    def test_most_specific_rule_wins(self):
        L = D.Layer({"default": "deny", "rules": [
            {"schema": "public", "access": "allow"},
            {"schema": "public", "table": "hr_*", "access": "deny"},
            {"schema": "public", "table": "hr_people", "column": "name", "access": "allow"},
            {"column": "ssn", "access": "mask", "mask": "hash"},
            {"schema": "public", "table": "people", "column": "ssn", "access": "allow"},
        ]})
        self.assertEqual(L.decision("db", "public", "orders", "id")["access"], "allow")
        self.assertEqual(L.decision("db", "public", "hr_pay", "amount")["access"], "deny")
        self.assertEqual(L.decision("db", "public", "hr_people", "name")["access"], "allow")       # a column rule beats a table rule
        self.assertEqual(L.decision("db", "public", "orders", "ssn"), dict(L.crules[1]))           # mask ssn everywhere ...
        self.assertEqual(L.decision("db", "public", "people", "ssn")["access"], "allow")           # ... except where named exactly
        self.assertEqual(L.decision("db", "sales", "orders", "id")["access"], "deny")               # the default
        self.assertEqual(L.decision("db", "sales", "orders", "ssn")["access"], "deny")              # a mask never opens a column ...
        self.assertEqual(L.decision("db", "public", "hr_pay", "ssn")["access"], "deny")             # ... nor a table denied more specifically
        self.assertTrue(L.may_see_table("db", "public", "hr_people"))                               # one column open: the table shows
        self.assertFalse(L.may_see_table("db", "public", "hr_pay"))
        self.assertTrue(L.may_see_schema("db", "public"))
        self.assertFalse(L.may_see_schema("db", "sales"))

    def test_ties_go_to_the_stricter_rule_and_system_schemas_stay_hidden(self):
        L = D.Layer({"default": "allow", "rules": [{"table": "t", "access": "allow"}, {"table": "t", "access": "deny"}]})
        self.assertEqual(L.table_access("", "s", "t")["access"], "deny")
        self.assertFalse(L.may_see_table("", "information_schema", "tables"))
        self.assertFalse(L.may_see_schema("", "pg_catalog"))
        L2 = D.Layer({"default": "deny", "rules": [{"schema": "information_schema", "access": "allow"}]})
        self.assertTrue(L2.may_see_table("", "information_schema", "tables"))                       # named exactly: visible
        self.assertTrue(D.Layer({}, "full").may_see_table("", "pg_catalog", "pg_class"))

    def test_bad_rules_are_refused(self):
        for bad in ({"access": "maybe"}, {"access": "mask", "mask": "rot13"}, {"column": "x", "access": "allow", "where": "a = 1"},
                    {"access": "allow", "where": "1 = 1; drop table x"}):
            with self.assertRaises(ValueError):
                D.clean_rule(bad)


class Rewrite(unittest.TestCase):
    def setUp(self):
        self.db = Db()
        self.addCleanup(self.db.c.close)

    def test_masks_row_filter_and_hidden_columns(self):
        rows = self.db.run("select * from customers")[0]
        self.assertEqual(len(rows), 1)                                                              # row filter: region = the person
        _id, name, ssn, email, region = rows[0]                                                     # note is gone
        self.assertEqual((name, ssn, region), ("Ann", "****3333", "EU"))
        self.assertEqual(email, hashlib.md5(b"saltann@x.io").hexdigest())
        self.assertEqual(self.db.run("select name from customers", user="US")[0], [("Bob",)])
        with self.assertRaises(sqlite3.OperationalError):                                           # a denied column does not exist for the query
            self.db.run("select note from customers")

    def test_aliases_joins_subqueries_and_ctes_see_only_the_layer(self):
        db = self.db
        self.assertEqual(db.run("select c.ssn, o.amount from customers c join orders o on o.customer_id = c.id")[0], [("****3333", 10.5)])
        self.assertEqual(db.run("select ssn from customers where ssn like '111%'")[0], [])          # filtering on a masked value finds nothing
        self.assertEqual(db.run("with x as (select * from customers) select ssn from x")[0], [("****3333",)])
        self.assertEqual(db.run("select (select max(ssn) from customers)")[0], [("****3333",)])
        self.assertEqual(db.run("select count(*) from customers c, orders o where c.id = o.customer_id")[0], [(1,)])
        self.assertEqual(db.run("select t.* from orders t order by 1 limit 1")[0], [(1, 1, 10.5)])
        self.assertEqual(db.run("select ((select max(amount) from orders) + 1)")[0], [(21.0,)])
        self.assertEqual(db.run("select name from customers union all select name from customers")[0], [("Ann",), ("Ann",)])

    def test_a_cte_named_like_a_table_does_not_open_the_table(self):
        db = self.db
        self.assertEqual(db.run("with customers as (select 1 as a) select * from customers")[0], [(1,)])
        r = db.run("select ssn from customers where 1 in (with customers as (select 1 as a) select a from customers)")[0]
        self.assertEqual(r, [("****3333",)])                                                        # the outer customers is the real table: secured
        with self.assertRaises(D.Denied):                                                           # a WITH query's own name is the table in its body
            db.run("with secrets as (select * from secrets) select * from secrets")
        with self.assertRaises(D.Denied):                                                           # a later name is the table in an earlier body
            db.run("with a as (select * from secrets), secrets as (select 1) select * from a")

    def test_denied_tables_and_tricks_are_refused(self):
        attempts = [
            "select * from secrets", "select * from main.secrets", 'select * from "secrets"', "select * from [secrets]", "select * from `secrets`",
            "select (select v from secrets limit 1)", "select * from orders where exists (select 1 from secrets)",
            "select * from customers /* */ union select k, v, 1, 2, 3 from secrets",
            "select * from customers; select * from secrets",
            "select * from orders, (select * from secrets) s",
            "select * from orders join secrets on 1 = 1",
            "select * from sqlite_master",
        ]
        for q in attempts:
            with self.subTest(q=q), self.assertRaises(D.Denied):
                self.db.run(q)

    def test_comments_and_quotes_cannot_hide_text(self):
        out = D.secure_script("select * from customers -- ; select * from secrets\n", "sqlite", LAYER, self.db.ctx())
        self.assertEqual(len(out), 1)
        self.assertNotIn("secrets", out[0])                                                         # comments never reach the database
        self.assertEqual(self.db.run("select 'a''; select * from secrets' as x")[0], [("a'; select * from secrets",)])
        with self.assertRaises(D.Denied):
            self.db.run("select * from customers /* not closed")

    def test_only_reading_statements_and_known_functions(self):
        for q in ("delete from orders", "update orders set amount = 0", "insert into orders values (3, 3, 3)", "drop table orders", "pragma table_info(orders)",
                  "attach database '/tmp/x' as x", "select load_extension('x')", "select readfile('/etc/passwd')", "select * from orders for update",
                  "explain select 1", "table orders", "select 1 into t", "select 1; vacuum"):
            with self.subTest(q=q), self.assertRaises(D.Denied):
                self.db.run(q)
        self.assertEqual(self.db.run("select upper(name), length(ssn), coalesce(null, 1), cast(id as text) from customers")[0], [("ANN", 8, 1, "1")])
        with self.assertRaises(D.Denied):
            D.secure_script("select my_udf(1)", "sqlite", LAYER, self.db.ctx())
        self.assertEqual(D.secure_script("select my_udf(1)", "sqlite", LAYER, self.db.ctx(functions=["my_udf"])), ["select my_udf(1)"])
        with self.assertRaises(D.Denied):                                                          # a quoted name is still a function call
            D.secure_script('select "load_extension"(1)', "sqlite", LAYER, self.db.ctx())

    def test_full_layer_reads_everything_but_still_only_reads(self):
        full = D.Layer({}, "full")
        self.assertEqual(self.db.run("select v from secrets", layer=full)[0], [("top secret",)])
        with self.assertRaises(D.Denied):
            self.db.run("delete from secrets", layer=full)

    def test_unknown_columns_or_schema_fail_closed(self):
        with self.assertRaises(D.Denied):                                                           # masks need the column list
            D.secure_script("select * from customers", "sqlite", LAYER, {"default_schema": "main", "columns_of": lambda *a: None})
        with self.assertRaises(D.Denied):                                                           # no default schema: say which table
            D.secure_script("select * from orders", "sqlite", LAYER, {"columns_of": self.db.cols})
        cat = {"default": "allow", "rules": [{"catalog": "prod", "table": "x", "access": "deny"}]}
        with self.assertRaises(D.Denied):                                                           # catalog rules need a known catalog
            D.secure_script("select * from x", "postgresql", cat, {"default_schema": "public"})


@unittest.skipUnless(D.sqlglot_version(), "sqlglot is not installed for this Python")
class SecondCheck(unittest.TestCase):
    """sqlglot reads the rewritten statement on its own: a table the rewrite did not check (a parser disagreement) is refused."""

    def test_tables_the_rewrite_did_not_check_are_refused(self):
        ok = {("", "main", "customers")}
        for sql in ("select * from main.secrets", "select * from secrets", "with x as (select 1) select * from x, secrets",
                    "select * from main.customers where exists (select 1 from main.secrets)"):
            with self.subTest(sql=sql), self.assertRaises(D.Denied):
                D.crosscheck(sql, "sqlite", ok)
        self.assertTrue(D.crosscheck("with c as (select 1) select * from c, main.customers", "sqlite", ok))
        self.assertTrue(D.crosscheck("select * from main.customers where 1 in (with customers as (select 1 a) select a from customers)", "sqlite", ok))
        with self.assertRaises(D.Denied):
            D.crosscheck("select * from (", "sqlite", ok)                                        # cannot read it: refused

    def test_it_runs_on_every_secured_statement(self):
        db = Db()
        self.addCleanup(db.c.close)
        self.assertEqual(db.run("with customers as (select 1 as a) select * from customers")[0], [(1,)])
        self.assertEqual(db.run("select name from customers")[0], [("Ann",)])


class Dialects(unittest.TestCase):
    def full(self, sql, dialect):
        return D.secure_script(sql, dialect, {"full": True}, {"default_schema": "s"})[0]

    def test_strings_are_written_again_for_the_dialect(self):
        self.assertEqual(self.full(r"select 'it''s \ ok' from t", "postgresql"), r"select E'it\'s \\ ok' from s.t")
        self.assertEqual(self.full(r"select 'a\'b' from t", "mysql"), r"select 'a''b' from s.t")      # MySQL: backslash escapes
        self.assertEqual(self.full(r"select 'a\\b' from t", "mysql"), r"select 'a\\b' from s.t")
        self.assertEqual(self.full('select "x" from t', "mysql"), "select 'x' from s.t")              # MySQL: "..." is a string
        self.assertEqual(self.full("select [a b] from [t]", "mssql"), "select [a b] from s.[t]")
        with self.assertRaises(D.Denied):
            self.full(r"select 'a\b' from t", "redshift")                                             # unsure how it reads a backslash: refuse
        with self.assertRaises(D.Denied):
            self.full("select E'\\x41' from t", "postgresql")
        with self.assertRaises(D.Denied):
            self.full("select $$x$$ from t", "postgresql")

    def test_common_analytics_sql_passes(self):
        for d, q in (("postgresql", "select region, sum(x) filter (where x > 0), percentile_cont(0.5) within group (order by x), row_number() over (partition by region "
                                    "order by d desc) from t join u using (id) where d >= now() - interval '30 days' group by rollup(region) order by 1 nulls last limit 5"),
                     ("postgresql", "select distinct on (c.id) c.id, x.v from c, lateral (select v from o where o.cid = c.id limit 1) x"),
                     ("postgresql", "with recursive r(n) as (select 1 union all select n + 1 from r where n < 5) select * from r"),
                     ("postgresql", "select extract(year from d), substring(s from 2 for 3), cast(x as numeric(10, 2)), arr[1] from t"),
                     ("mssql", "select top (10) [Name] from dbo.[Orders] o cross apply (select top 1 * from dbo.lines l where l.oid = o.id) x"),
                     ("oracle", "select * from dual"), ("postgresql", "select * from (values (1), (2)) as v(x)")):
            with self.subTest(q=q):
                self.full(q, d)
        self.assertEqual(self.full(r"select 1 from t where s like 'a\%b'", "mysql"), r"select 1 from s.t where s like 'a\\%b'")   # \% stays two characters

    def test_mysql_comment_rules(self):
        self.assertEqual(self.full("select 1--1 from t", "mysql"), "select 1 - - 1 from s.t")         # not a comment in MySQL
        self.assertEqual(self.full("select 1 # x\nfrom t", "mysql"), "select 1 from s.t")
        self.assertEqual(self.full("select 1 /*!50000 from secrets */ from t", "mysql"), "select 1 from s.t")    # dropped, never run

    def test_unquoted_names_fold_like_the_database(self):
        L = {"default": "allow", "rules": [{"schema": "public", "table": "people", "column": "ssn", "access": "mask"}]}
        out = D.secure_script("select * from People", "postgresql", L, {"default_schema": "public", "columns_of": lambda c, s, t: ["id", "ssn"] if t == "people" else None})[0]
        self.assertIn("'****' AS ssn", out)
        self.assertIn("FROM public.People", out)


class Sheet(unittest.TestCase):
    def test_export_edit_import_round_trip(self):
        rows = [["", "main", "customers", "table", "id", "INTEGER"], ["", "main", "customers", "table", "ssn", "TEXT"], ["", "main", "orders", "table", "id", "INTEGER"]]
        layers = {"analyst": D.clean_layer({"default": "deny", "rules": [{"table": "customers", "access": "allow"},
                                                                          {"schema": "main", "table": "customers", "column": "ssn", "access": "mask", "mask": "hash"},
                                                                          {"table": "hr_*", "access": "deny"}]})}
        text = D.export_csv(rows, layers)
        lines = text.splitlines()
        self.assertEqual(lines[0], "catalog,schema,table,column,type,analyst")
        self.assertEqual(lines[1], "*,*,*,,(default),deny")
        self.assertIn("*,*,hr_*,,(pattern),deny", lines)
        self.assertIn(",main,customers,ssn,TEXT,mask:hash", lines)
        edited = text.replace(",main,orders,,table,", ",main,orders,,table,allow where amount > 0").replace("analyst\n", "analyst,support\n", 1)
        edited = edited.replace(",main,customers,ssn,TEXT,mask:hash", ",main,customers,ssn,TEXT,mask:hash,deny")
        new, names = D.import_csv(edited, layers)
        self.assertEqual(sorted(names), ["analyst", "support"])
        a = D.Layer(new["analyst"])
        self.assertEqual(a.table_access("", "main", "orders").get("where"), "amount > 0")
        self.assertEqual(a.decision("", "main", "customers", "ssn")["mask"], "hash")
        self.assertEqual(D.Layer(new["support"]).decision("", "main", "customers", "ssn")["access"], "deny")
        again, _ = D.import_csv(D.export_csv(rows, new), new)
        self.assertEqual(again, new)                                                                # export -> import changes nothing

    def test_bad_cells_name_their_row(self):
        with self.assertRaises(ValueError) as cm:
            D.import_csv("catalog,schema,table,column,type,a\n,main,t,,table,perhaps\n", {})
        self.assertIn("row 2", str(cm.exception))
        with self.assertRaises(ValueError):
            D.import_csv("name,x\n", {})


class Listings(unittest.TestCase):
    def test_hidden_tables_and_columns_leave_the_answers(self):
        L = D.Layer(LAYER, "x")
        r = {"ok": True, "schema": "main", "schemas": ["main"], "tables": [{"name": "customers", "kind": "table"}, {"name": "secrets", "kind": "table"}]}
        self.assertEqual([t["name"] for t in D.filter_answer(L, "tables", r)["tables"]], ["customers"])
        cols = {"ok": True, "columns": [{"name": "id"}, {"name": "ssn"}, {"name": "note"}]}
        out = D.filter_answer(L, "columns", cols, "", "main", "customers")["columns"]
        self.assertEqual([c["name"] for c in out], ["id", "ssn"])
        self.assertEqual(out[1]["type"], "masked (last4)")
        self.assertFalse(D.filter_answer(L, "columns", cols, "", "main", "secrets")["ok"])
        dg = {"ok": True, "schema": "main", "tables": [{"name": "secrets", "columns": [{"name": "k"}]}, {"name": "customers", "columns": [{"name": "note"}, {"name": "id"}],
                                                                                                         "fks": [{"cols": ["note"], "to": "x", "to_cols": ["y"]}]}]}
        t = D.filter_answer(L, "digest", dg)["tables"]
        self.assertEqual([(x["name"], [c["name"] for c in x["columns"]], x["fks"]) for x in t], [("customers", ["id"], [])])


if __name__ == "__main__":
    unittest.main()
