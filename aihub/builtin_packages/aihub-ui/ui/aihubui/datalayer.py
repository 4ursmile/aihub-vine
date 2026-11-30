"""AI Suite data layer: who may see which catalog / schema / table / column of a SHARED connection, and the SQL rewrite that enforces it.
Stdlib only: the suite filters schema listings with it, sqlrunner.py (in the connection's Python) secures every statement with secure_script().

A LAYER (one per audience, kept on the connection) is
    {"default": "deny" | "allow", "rules": [{"catalog", "schema", "table", "column", "access", "mask", "where"}]}
  catalog / schema / table / column: names or patterns (* and ?), case-insensitive; "" or "*" = any. A rule without a column is a TABLE rule
  (access to the table, the default for its columns, an optional row filter `where`); a rule with a column is a COLUMN rule.
  access: allow | deny | mask.  mask: redact (****) | null | hash (salted md5) | last4 | sql:<expression with {col}>.
  where: an SQL condition added to every read of the table ({user} = the person's name, {groups} = their groups, as quoted literals).
The most specific rule wins (column rules before table rules; exact names before patterns; on a tie deny > mask > allow); no rule = the default.
A table denied by a table rule stays denied for a column rule that names the table less specifically, and a mask only changes how a column the
person may see shows: "mask ssn everywhere" opens no table and no column.
System schemas (information_schema, pg_catalog, sys ...) stay hidden unless a rule names them exactly. The built-in layer "full" sees everything.

How secure() enforces a layer on a statement (fail closed: anything it does not understand is refused, never passed through):
  1. the SQL is tokenized here and WRITTEN AGAIN from those tokens only: comments are dropped, strings and quoted names re-quoted for the
     dialect, so the database runs exactly the tokens that were checked (no comment, quoting or escaping tricks);
  2. only reading statements: SELECT / WITH / VALUES / set operations; no INTO, FOR UPDATE, TABLE, variables, unknown syntax;
  3. every function must be on the allow-list (plus the connection's own list): no file readers, no "run this SQL text" functions;
  4. every table in a FROM / JOIN is resolved (catalog and schema from the connection when not written) and REPLACED by the layer's view of it:
        fully allowed -> its qualified name;   otherwise -> (SELECT allowed columns, mask(col) AS col FROM table WHERE row filter) alias
     so whatever the rest of the query does (aliases, joins, functions, WHERE, ORDER BY) only ever sees allowed and masked values.
Names of common table expressions (WITH x AS ...) are only treated as such where the database surely does too; in doubt a name is a table.
  5. when sqlglot is installed in the connection's Python, a SECOND, independent check parses the rewritten statement with it: every real table it
     finds (by its own scoping of WITH names) must be one this rewrite put there, else the statement is refused (the two parsers disagree)."""
import csv
import fnmatch
import io
import re

ACCESS = ("allow", "deny", "mask")
MASKS = ("redact", "null", "hash", "last4")
FULL = "full"                                   # the built-in layer: everything the connection's login can read
SYSTEM_SCHEMAS = {"information_schema", "pg_catalog", "pg_toast", "pg_temp", "mysql", "performance_schema", "sys", "account_usage", "__internal_schema"}
SYSTEM_TABLES = {"sqlite_master", "sqlite_schema", "sqlite_temp_master", "sqlite_temp_schema", "sqlite_sequence", "sqlite_stat1", "sqlite_stat4"}
SYSTEM_CATALOGS = {"system"}


class Denied(ValueError):
    """The statement breaks the layer (or uses something the data layer cannot check)."""


# ---------------------------------------------------------------- rules

def _pat(v):
    v = str(v if v is not None else "").strip().lower()
    return v or "*"


def _spec(p):
    """2 = an exact name, 1 = a pattern with some letters, 0 = '*'."""
    return 0 if p == "*" else 1 if any(c in p for c in "*?[") else 2


def _hit(p, v):
    return p == "*" or (fnmatch.fnmatchcase(str(v or "").lower(), p) if _spec(p) == 1 else str(v or "").lower() == p)


RESTRICT = {"allow": 0, "mask": 1, "deny": 2}
NO_RULE = (-1, -1, -1)


def _tspec(r):
    return (_spec(r["table"]), _spec(r["schema"]), _spec(r["catalog"])) if r else NO_RULE


def clean_rule(r):
    """A rule as stored, or ValueError."""
    if not isinstance(r, dict):
        raise ValueError("a rule is an object")
    acc = str(r.get("access") or "").strip().lower()
    if acc not in ACCESS:
        raise ValueError("access is allow, deny or mask (not %r)" % acc)
    out = {"catalog": _pat(r.get("catalog")), "schema": _pat(r.get("schema")), "table": _pat(r.get("table")),
           "column": str(r.get("column") or "").strip().lower(), "access": acc}
    if acc == "mask":
        m = str(r.get("mask") or "redact").strip()
        if m.lower() in MASKS:
            m = m.lower()
        elif not (m.lower().startswith("sql:") and "{col}" in m):
            raise ValueError("mask is redact, null, hash, last4 or sql:<expression with {col}> (not %r)" % m)
        out["mask"] = m
    w = str(r.get("where") or "").strip()
    if w:
        if out["column"]:
            raise ValueError("a row filter (where) belongs on a table rule (no column)")
        if ";" in w or "--" in w or "/*" in w:
            raise ValueError("a row filter is one condition (no ; or comments)")
        out["where"] = w[:2000]
    return out


def clean_layer(d):
    """A layer as stored ({default, rules}), or ValueError naming the bad rule."""
    d = d if isinstance(d, dict) else {}
    rules = []
    for n, r in enumerate(d.get("rules") or [], 1):
        try:
            rules.append(clean_rule(r))
        except ValueError as e:
            raise ValueError("rule %d: %s" % (n, e))
    return {"default": "allow" if str(d.get("default") or "").lower() == "allow" else "deny", "rules": rules}


class Layer:
    """One layer, ready to answer: decision(...) for one column, table(...) for a table, may_see_*() for schema listings."""

    def __init__(self, d, name=""):
        self.name = name
        self.full = name == FULL or bool(isinstance(d, dict) and d.get("full"))
        c = {"default": "allow", "rules": []} if self.full else clean_layer(d)
        self.default = c["default"]
        self.trules = [r for r in c["rules"] if not r["column"]]
        self.crules = [r for r in c["rules"] if r["column"]]

    def _system(self, cat, sch, tbl):
        """A system object no exact rule names: hidden."""
        if self.full:
            return False
        s, t, c = str(sch or "").lower(), str(tbl or "").lower(), str(cat or "").lower()
        if s in SYSTEM_SCHEMAS:
            return not any(_spec(r["schema"]) == 2 and r["schema"] == s and r["access"] != "deny" for r in self.trules + self.crules)
        if t in SYSTEM_TABLES:
            return not any(_spec(r["table"]) == 2 and r["table"] == t and r["access"] != "deny" for r in self.trules + self.crules)
        if c in SYSTEM_CATALOGS:
            return not any(_spec(r["catalog"]) == 2 and r["catalog"] == c and r["access"] != "deny" for r in self.trules + self.crules)
        return False

    def table_rule(self, cat, sch, tbl):
        best, key = None, None
        for r in self.trules:
            if _hit(r["catalog"], cat) and _hit(r["schema"], sch) and _hit(r["table"], tbl):
                k = (_spec(r["table"]), _spec(r["schema"]), _spec(r["catalog"]), RESTRICT[r["access"]])
                if key is None or k > key:
                    best, key = r, k
        return best

    def table_access(self, cat, sch, tbl):
        if self._system(cat, sch, tbl):
            return {"access": "deny"}
        r = self.table_rule(cat, sch, tbl)
        return r or {"access": self.default}

    def decision(self, cat, sch, tbl, col):
        """-> {"access": allow|deny|mask, "mask"?} for one column."""
        if self.full:
            return {"access": "allow"}
        if self._system(cat, sch, tbl):
            return {"access": "deny"}
        t = self.table_access(cat, sch, tbl)
        floor = _tspec(t if "table" in t else None) if t["access"] == "deny" else NO_RULE
        best = self._best_col(cat, sch, tbl, col, floor, None)
        base = {"access": t["access"], "mask": t.get("mask", "redact")} if t["access"] == "mask" else {"access": t["access"]}
        if best is None:
            return base
        if best["access"] == "mask":                            # a mask changes how a visible column shows; it never opens one
            opener = self._best_col(cat, sch, tbl, col, floor, ("allow", "deny"))
            if (opener or base)["access"] == "deny":
                return {"access": "deny"}
        return best

    def _best_col(self, cat, sch, tbl, col, floor, kinds):
        best, key = None, None
        for r in self.crules:
            if (kinds is None or r["access"] in kinds) and _hit(r["column"], col) and _hit(r["catalog"], cat) and _hit(r["schema"], sch) \
                    and _hit(r["table"], tbl) and _tspec(r) >= floor:
                k = (_spec(r["column"]), _spec(r["table"]), _spec(r["schema"]), _spec(r["catalog"]), RESTRICT[r["access"]])
                if key is None or k > key:
                    best, key = r, k
        return best

    def _col_rules_open(self, cat, sch, tbl):
        """Does a column rule open some column of this table (one at least as specific about the table as a rule that denies it)?"""
        t = self.table_access(cat, sch, tbl)
        floor = _tspec(t if "table" in t else None) if t["access"] == "deny" else NO_RULE
        return any(r["access"] == "allow" and _hit(r["catalog"], cat) and _hit(r["schema"], sch) and _hit(r["table"], tbl) and _tspec(r) >= floor
                   for r in self.crules)

    def may_see_table(self, cat, sch, tbl):
        if self.full:
            return True
        if self._system(cat, sch, tbl):
            return False
        return self.table_access(cat, sch, tbl)["access"] != "deny" or self._col_rules_open(cat, sch, tbl)

    def may_see_schema(self, cat, sch):
        if self.full:
            return True
        if str(sch or "").lower() in SYSTEM_SCHEMAS and self._system(cat, sch, ""):
            return False
        best, key = None, None
        for r in self.trules:                                   # what an unknown table of this schema gets
            if r["table"] == "*" and _hit(r["catalog"], cat) and _hit(r["schema"], sch):
                k = (_spec(r["schema"]), _spec(r["catalog"]), RESTRICT[r["access"]])
                if key is None or k > key:
                    best, key = r, k
        if (best or {"access": self.default})["access"] != "deny":
            return True
        return any(r["access"] != "deny" and _hit(r["catalog"], cat) and _hit(r["schema"], sch) for r in self.trules) or \
            any(r["access"] == "allow" and _hit(r["catalog"], cat) and _hit(r["schema"], sch) for r in self.crules)

    def may_see_catalog(self, cat):
        if self.full:
            return True
        if str(cat or "").lower() in SYSTEM_CATALOGS and self._system(cat, "", ""):
            return False
        return self.default != "deny" or any(r["access"] != "deny" and _hit(r["catalog"], cat) for r in self.trules) or \
            any(r["access"] == "allow" and _hit(r["catalog"], cat) for r in self.crules)

    def view(self, cat, sch, tbl, columns):
        """How a query reads one table. COLUMNS: its column names (None = unknown).
        -> ("deny", None, None) | ("full", None, where) | ("wrap", [(column, decision)], where)"""
        if self.full:
            return ("full", None, None)
        t = self.table_access(cat, sch, tbl)
        where = t.get("where") if t["access"] != "deny" else None
        if columns is None:                                     # decided without the columns when possible, else None = ask for them
            if t["access"] == "allow" and not self._col_rules_restrict(cat, sch, tbl) and not where:
                return ("full", None, None)
            if t["access"] == "deny" and not self._col_rules_open(cat, sch, tbl):
                return ("deny", None, None)
            return None
        cols = [(c, self.decision(cat, sch, tbl, c)) for c in columns]
        seen = [x for x in cols if x[1]["access"] != "deny"]
        if not seen:
            return ("deny", None, None)
        if len(seen) == len(cols) and all(x[1]["access"] == "allow" for x in cols) and not where:
            return ("full", None, None)
        return ("wrap", seen, where)

    def _col_rules_restrict(self, cat, sch, tbl):        # (any column rule that is not a plain allow: the columns must be looked at)
        return any(r["access"] != "allow" and _hit(r["catalog"], cat) and _hit(r["schema"], sch) and _hit(r["table"], tbl) for r in self.crules)


# ---------------------------------------------------------------- filtering schema listings (the runner's answers) for one layer

def filter_answer(layer, act, r, catalog="", schema="", table=""):
    """The runner's answer for tables / columns / digest with what LAYER may not see taken out (masked columns are marked).
    The runner tells the catalog and schema it read (dcat / dschema) when the request named none."""
    if layer.full or not isinstance(r, dict) or not r.get("ok"):
        return r
    r = dict(r)
    cat = str(r.get("catalog") or catalog or r.get("dcat") or "")
    if isinstance(r.get("catalogs"), list):
        r["catalogs"] = [c for c in r["catalogs"] if layer.may_see_catalog(c)]
    if isinstance(r.get("schemas"), list):
        r["schemas"] = [s for s in r["schemas"] if layer.may_see_schema(cat, s)]
    sch = r.get("schema") or schema or r.get("dschema") or ""
    if act in ("tables", "digest"):
        tabs = []
        for t in r.get("tables") or []:
            if not layer.may_see_table(cat, sch, t.get("name")):
                continue
            t = dict(t)
            if "columns" in t:
                had = bool(t.get("columns"))
                t["columns"] = _cols(layer, cat, sch, t["name"], t.get("columns") or [])
                if had and not t["columns"]:
                    continue
                t.pop("more_columns", None) if len(t["columns"]) < len(t.get("columns") or []) else None
                vis = {c["name"].lower() for c in t["columns"]}
                t["fks"] = [f for f in t.get("fks") or [] if all(str(x).lower() in vis for x in f.get("cols") or [])
                            and layer.may_see_table(cat, sch, f.get("to"))]
            tabs.append(t)
        if "total" in r:
            r["total"] = len(tabs) if len(tabs) < len(r.get("tables") or []) else r["total"]
        r["tables"] = tabs
    if act == "columns":
        if not layer.may_see_table(cat, sch, table):
            return {"ok": False, "error": "you have no access to %s" % table}
        r["columns"] = _cols(layer, cat, sch, table, r.get("columns") or [])
    return r


def _cols(layer, cat, sch, tbl, cols):
    out = []
    for c in cols:
        d = layer.decision(cat, sch, tbl, c.get("name"))
        if d["access"] == "deny":
            continue
        if d["access"] == "mask":
            m = d.get("mask") or "redact"
            c = dict(c, type="masked (%s)" % ("expression" if m.lower().startswith("sql:") else m), masked=True)
        out.append(c)
    return out


# ---------------------------------------------------------------- the catalog sheet (CSV): export the objects of a connection, edit, import

CSV_HEAD = ["catalog", "schema", "table", "column", "type"]


def cell_of(rule):
    if not rule:
        return ""
    s = rule["access"]
    if s == "mask":
        s += "" if rule.get("mask", "redact") == "redact" else ":" + rule["mask"]
    if rule.get("where"):
        s += " where " + rule["where"]
    return s


def parse_cell(v):
    """'allow' | 'deny' | 'mask[:kind]' plus ' where <condition>' (table rows) -> {access, mask?, where?} or None (empty)."""
    v = str(v or "").strip()
    if not v:
        return None
    m = re.match(r"(?is)^(allow|deny|mask(?::(.+?))?)(?:\s+where\s+(.+))?$", v)
    if not m:
        raise ValueError("%r is not allow, deny, mask[:redact|null|hash|last4|sql:...] (plus an optional `where ...` on a table row)" % v)
    acc = m.group(1).split(":")[0].lower()
    r = {"access": acc}
    if acc == "mask":
        r["mask"] = (m.group(2) or "redact").strip()
    if m.group(3):
        r["where"] = m.group(3).strip()
    return r


def export_csv(rows, layers):
    """ROWS: [[catalog, schema, table, kind, column, type]] from the runner's `catalog` action. LAYERS: {name: stored layer}.
    -> CSV text: one row per table (column empty, type = table|view) and per column, a column per layer holding the rule set for exactly that
    object ('' = none); the first row (* * *) holds each layer's default; rules with patterns come right after it."""
    names = sorted(layers)
    out = io.StringIO()
    w = csv.writer(out, lineterminator="\n")
    w.writerow(CSV_HEAD + names)
    w.writerow(["*", "*", "*", "", "(default)"] + [layers[n].get("default", "deny") for n in names])
    exact, pats = {}, {}
    for n in names:
        for r in layers[n].get("rules") or []:
            key = (r["catalog"], r["schema"], r["table"], r["column"])
            pattern = _spec(r["catalog"]) == 1 or _spec(r["schema"]) != 2 or _spec(r["table"]) != 2 or (r["column"] and _spec(r["column"]) != 2)
            (pats if pattern else exact).setdefault(key, {})[n] = r
    for key, by in pats.items():
        w.writerow([key[0], key[1], key[2], key[3], "(pattern)"] + [cell_of(by.get(n)) for n in names])
    seen = set()
    last = None
    for cat, sch, tbl, kind, col, typ in rows:
        tk = (_pat(cat), _pat(sch), _pat(tbl), "")
        if (cat, sch, tbl) != last:
            last = (cat, sch, tbl)
            w.writerow([cat, sch, tbl, "", kind or "table"] + [cell_of(exact.get(tk, {}).get(n)) for n in names])
            seen.add(tk)
        if col:
            ck = (_pat(cat), _pat(sch), _pat(tbl), str(col).lower())
            w.writerow([cat, sch, tbl, col, typ or ""] + [cell_of(exact.get(ck, {}).get(n)) for n in names])
            seen.add(ck)
    for key, by in sorted(exact.items()):                       # rules for objects the catalog no longer lists: kept visible
        if key not in seen:
            w.writerow([key[0], key[1], key[2], key[3], "(not found)"] + [cell_of(by.get(n)) for n in names])
    return out.getvalue()


def import_csv(text, layers):
    """Rebuild every layer that has a column in the sheet (others are kept). -> (new layers dict, [layer names changed]). ValueError lists
    every bad cell (row numbers as a spreadsheet shows them); nothing is changed then."""
    rd = csv.reader(io.StringIO(text.lstrip("﻿")))
    try:
        head = [h.strip() for h in next(rd)]
    except StopIteration:
        raise ValueError("the file is empty")
    low = [h.lower() for h in head]
    if low[:4] != CSV_HEAD[:4]:
        raise ValueError("the first row must start with catalog, schema, table, column (as an exported sheet does)")
    first = 5 if len(low) > 4 and low[4] == "type" else 4
    lnames = [h for h in head[first:]]
    for n in lnames:
        if not re.match(r"^[A-Za-z0-9][\w .-]{0,40}$", n) or n.lower() == FULL:
            raise ValueError("%r cannot be a layer name (letters, digits, space . _ -; not 'full')" % n)
    if not lnames:
        raise ValueError("the sheet has no layer columns after %s" % head[first - 1])
    new = {n: {"default": (layers.get(n) or {}).get("default", "deny"), "rules": []} for n in lnames}
    errs = []
    for no, row in enumerate(rd, 2):
        if not any(x.strip() for x in row):
            continue
        row = row + [""] * (first + len(lnames) - len(row))
        cat, sch, tbl, col = (row[0].strip(), row[1].strip(), row[2].strip(), row[3].strip())
        for j, n in enumerate(lnames):
            v = row[first + j]
            try:
                c = parse_cell(v)
                if c is None:
                    continue
                if _pat(cat) == "*" and _pat(sch) == "*" and _pat(tbl) == "*" and not col and not c.get("where"):
                    if c["access"] == "mask":
                        raise ValueError("the default is allow or deny")
                    new[n]["default"] = c["access"]
                    continue
                new[n]["rules"].append(clean_rule(dict(c, catalog=cat, schema=sch, table=tbl, column=col)))
            except ValueError as e:
                errs.append("row %d, %s: %s" % (no, n, e))
    if errs:
        raise ValueError("; ".join(errs[:20]) + (" (and %d more)" % (len(errs) - 20) if len(errs) > 20 else ""))
    out = dict(layers)
    out.update(new)
    return out, lnames


# ---------------------------------------------------------------- SQL: dialects

def _d(**k):
    base = {"sq": "'", "iq": '"', "out_iq": '"', "bs": "reject", "hashc": False, "dash_space": False, "nested": False, "fold": "cs", "pgops": False}
    base.update(k)
    return base


DIALECTS = {
    "postgresql": _d(bs="pg", nested=True, fold="lower", pgops=True),
    "cockroachdb": _d(bs="pg", nested=True, fold="lower", pgops=True),
    "redshift": _d(fold="lower"),
    "sqlite": _d(iq='"`[', bs="plain", fold="ci"),
    "mysql": _d(sq="'\"", iq="`", out_iq="`", bs="mysql", hashc=True, dash_space=True),
    "mariadb": _d(sq="'\"", iq="`", out_iq="`", bs="mysql", hashc=True, dash_space=True),
    "mssql": _d(iq='"[', out_iq="[", bs="plain", nested=True, fold="ci"),
    "oracle": _d(bs="plain", fold="upper"),
    "trino": _d(bs="plain", fold="lower"),
    "duckdb": _d(bs="plain", fold="ci"),
    "snowflake": _d(bs="esc", fold="upper"),
    "bigquery": _d(sq="'\"", iq="`", out_iq="`", bs="esc", hashc=True),
    "databricks": _d(sq="'\"", iq="`", out_iq="`", bs="esc", fold="ci"),
    "clickhouse": _d(iq='"`', out_iq="`", bs="mysql"),
}


def dialect_of(name):
    n = str(name or "").lower()
    n = {"postgres": "postgresql", "pg": "postgresql", "tsql": "mssql", "sqlserver": "mssql", "mssql-odbc": "mssql", "spark": "databricks",
         "doris": "mysql", "starrocks": "mysql"}.get(n, n)
    return n, DIALECTS.get(n, _d())


# functions a query may call: plain scalar / aggregate / window / date / text / json functions and type names. Anything else (file readers,
# "run this SQL text" helpers, sleep, sequences, settings, the database's own procedures) is refused unless the connection adds it.
FUNCS = set("""
abs acos acosh add_months age any_value approx_count_distinct approx_distinct approx_percentile array_agg array_contains array_join array_length
array_position array_remove array_size array_to_string arrays_overlap ascii asin asinh atan atan2 atanh avg bit_and bit_count bit_length bit_or bit_xor
bitand bool_and bool_or btrim cardinality cast cbrt ceil ceiling char char_length character_length charindex chr coalesce concat concat_ws contains convert
corr cos cosh cot count count_big count_if covar_pop covar_samp cume_dist current_date current_time current_timestamp date date_add date_diff date_format
date_from_parts date_part date_sub date_trunc dateadd datediff datediff_big datefromparts datename datepart datetime day dayname dayofmonth dayofweek
dayofweek_iso dayofyear days decode degrees dense_rank div e element_at ends_with endswith eomonth every exp extract first first_value floor format
format_datetime from_iso8601_date from_iso8601_timestamp from_unixtime getdate getutcdate greatest group_concat grouping hash hex hour iff ifnull iif ilike
initcap instr isnull isnumeric json_array_length json_build_array json_build_object json_extract json_extract_path json_extract_path_text
json_extract_scalar json_object json_object_agg json_query json_typeof json_value jsonb_array_length jsonb_build_array jsonb_build_object
jsonb_extract_path jsonb_extract_path_text jsonb_object_agg jsonb_typeof julianday kurtosis lag last last_day last_value lcase lead least left len length
listagg ln localtime localtimestamp locate log log10 log2 lower lpad ltrim make_date make_interval make_time make_timestamp max md5 median min minute mod
mode month monthname months_between nchar now ntile nth_value nullif nullifzero nvl nvl2 octet_length overlay parse_datetime percent_rank
percentile_cont percentile_disc pi position pow power quarter radians rand random rank regexp_count regexp_extract regexp_instr regexp_like
regexp_matches regexp_replace regexp_split_to_array regexp_substr repeat replace replicate reverse right round row row_number rpad rtrim second sha1 sha2
sha256 sha512 sign sin sinh skewness soundex space split split_part sqrt square starts_with startswith stddev stddev_pop stddev_samp str_to_date strftime
string_agg string_to_array strpos stuff substr substring sum sysdatetime tan tanh time timediff timestamp timestampadd timestampdiff to_char to_date
to_hex to_number to_timestamp today translate trim trunc truncate try_cast try_convert typeof ucase unicode unix_timestamp upper var_pop var_samp
variance week weekday weekofyear width_bucket year yearweek zeroifnull
bigint binary bit bool boolean bytea char character date datetime datetime2 datetimeoffset dec decimal double float float4 float8 int int2 int4 int8
integer interval money nchar number numeric nvarchar nvarchar2 raw real smalldatetime smallint smallmoney string text time timestamp timestamptz tinyint
uuid varbinary varchar varchar2
""".split())
TABLE_FUNCS = {"unnest", "generate_series", "json_each", "jsonb_each", "json_each_text", "jsonb_each_text", "json_array_elements", "jsonb_array_elements",
               "json_array_elements_text", "jsonb_array_elements_text", "string_split", "openjson", "range", "flatten", "explode"}
FROM_FUNCS = {"extract", "substring", "substr", "trim", "btrim", "ltrim", "rtrim", "overlay", "position", "date_part"}
NONFUNC = set("""in exists any all some over filter and or not on using as when then else case is between like ilike rlike regexp similar escape distinct
where by array interval group within partition order having top rollup cube grouping sets limit offset union intersect except minus asc desc nulls
rows range groups preceding following current unbounded exclude keep collate at zone character varying precision without time
""".split())
RESERVED = set("""select from where group having order limit offset fetch union intersect except minus join inner left right full outer cross natural on
using as with into for window qualify lateral apply straight_join tablesample pivot unpivot match_recognize final sample prewhere values table and or
not case when then else end is null true false in between like ilike exists distinct all any some by asc desc set only semi anti asof positional global
array returning
""".split())
SELECT_STOP = {"FROM", "WHERE", "GROUP", "HAVING", "WINDOW", "QUALIFY", "ORDER", "LIMIT", "OFFSET", "FETCH", "UNION", "INTERSECT", "EXCEPT", "MINUS",
               "INTO", "FOR"}
SETOPS = {"UNION", "INTERSECT", "EXCEPT", "MINUS"}
JOIN_WORDS = {"NATURAL", "LEFT", "RIGHT", "FULL", "OUTER", "INNER", "CROSS", "SEMI", "ANTI", "ASOF", "POSITIONAL", "GLOBAL"}
JOIN_STOP = JOIN_WORDS | {"JOIN", "STRAIGHT_JOIN"}
FORBIDDEN = {"TABLE", "INTO", "LATERAL", "EXECUTE", "EXEC", "CALL", "PRAGMA", "ATTACH", "DETACH", "COPY", "LOAD", "GRANT", "REVOKE", "INSERT", "UPDATE",
             "DELETE", "MERGE", "UPSERT", "REPLACE_INTO", "CREATE", "DROP", "ALTER", "TRUNCATE", "VACUUM", "ANALYZE", "REINDEX", "LOCK", "UNLOCK",
             "HANDLER", "OUTFILE", "DUMPFILE", "CONNECT", "PRIOR"}
OPS = ["->>", "#>>", "::", "<=>", "<=", ">=", "<>", "!=", "==", "||", "->", "#>", "@>", "<@", "@@", "#-", "<<", ">>", "&&"]
PG_OPS = {"#>>", "#>", "@>", "<@", "@@", "#-"}
SINGLE = set("()[],.;+-*/%=<>!|&^~")
SIMPLE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


class Tok:
    __slots__ = ("k", "v", "up", "sp", "pre")

    def __init__(self, k, v, sp, pre=""):
        self.k, self.v, self.sp, self.pre = k, v, sp, pre          # k: w word, q quoted name, s string, n number, b :bind, o operator
        self.up = v.upper() if k == "w" else ""

    def __repr__(self):
        return "%s:%s" % (self.k, self.v)


def tokenize(sql, cfg):
    toks, i, n, sp = [], 0, len(sql), False
    while i < n:
        ch = sql[i]
        if ch.isspace():
            sp, i = True, i + 1
            continue
        if sql.startswith("--", i) and not (cfg["dash_space"] and i + 2 < n and not sql[i + 2].isspace()):
            j = sql.find("\n", i)
            i, sp = (n if j < 0 else j + 1), True
            continue
        if ch == "#" and cfg["hashc"]:
            j = sql.find("\n", i)
            i, sp = (n if j < 0 else j + 1), True
            continue
        if sql.startswith("/*", i):
            depth, j = 1, i + 2
            while j < n and depth:
                if sql.startswith("*/", j):
                    depth, j = depth - 1, j + 2
                elif cfg["nested"] and sql.startswith("/*", j):
                    depth, j = depth + 1, j + 2
                else:
                    j += 1
            if depth:
                raise Denied("a /* comment is not closed")
            i, sp = j, True
            continue
        if ch in cfg["sq"] or ch == "'":
            v, i = _string(sql, i, ch, cfg)
            toks.append(Tok("s", v, sp))
            sp = False
            continue
        if ch in cfg["iq"]:
            close = "]" if ch == "[" else ch
            j, buf = i + 1, []
            while True:
                if j >= n:
                    raise Denied("a quoted name is not closed")
                if sql[j] == close:
                    if j + 1 < n and sql[j + 1] == close:
                        buf.append(close)
                        j += 2
                        continue
                    break
                buf.append(sql[j])
                j += 1
            if not buf:
                raise Denied("an empty quoted name")
            toks.append(Tok("q", "".join(buf), sp))
            i, sp = j + 1, False
            continue
        if ch.isalpha() or ch == "_":
            j = i + 1
            while j < n and (sql[j].isalnum() or sql[j] in "_$"):
                j += 1
            word = sql[i:j]
            if j < n and sql[j] == "'" and word.upper() in ("N", "X", "B", "E", "R", "U", "U&"):
                up = word.upper()
                if up in ("E", "U"):
                    raise Denied("%s'...' strings are not supported by the data layer: write a plain '...' string" % word)
                if up == "R":
                    if cfg["bs"] != "esc":
                        raise Denied("r'...' strings are not supported on this connection")
                    v, i = _string(sql, j, "'", dict(cfg, bs="plain"))
                    toks.append(Tok("s", v, sp))
                else:
                    v, i = _string(sql, j, "'", dict(cfg, bs="plain") if up in ("X", "B") else cfg)
                    if up == "X" and not re.match(r"^[0-9A-Fa-f]*$", v) or up == "B" and not re.match(r"^[01]*$", v):
                        raise Denied("a bad %s'...' literal" % up)
                    toks.append(Tok("s", v, sp, pre=up))
                sp = False
                continue
            toks.append(Tok("w", word, sp))
            i, sp = j, False
            continue
        if ch.isdigit() or (ch == "." and i + 1 < n and sql[i + 1].isdigit()):
            m = re.compile(r"0[xX][0-9a-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?").match(sql, i)
            j = m.end()
            if j < n and (sql[j].isalpha() or sql[j] == "_"):
                raise Denied("%r: put a space between a number and a name" % sql[i:j + 1])
            toks.append(Tok("n", sql[i:j], sp))
            i, sp = j, False
            continue
        if ch == ":" and not sql.startswith("::", i) and i + 1 < n and (sql[i + 1].isalpha() or sql[i + 1] == "_") and not (toks and toks[-1].k == "o" and toks[-1].v == ":"):
            j = i + 2
            while j < n and (sql[j].isalnum() or sql[j] == "_"):
                j += 1
            toks.append(Tok("b", sql[i:j], sp))
            i, sp = j, False
            continue
        op = next((o for o in OPS if sql.startswith(o, i)), None)
        if op in PG_OPS and not cfg["pgops"]:
            op = None
        if op is None and ch in SINGLE:
            op = ch
        if op is None and ch in "#@" and cfg["pgops"]:
            op = ch
        if op is None:
            raise Denied("%r is not supported by the data layer" % ch)
        toks.append(Tok("o", op, sp))
        i, sp = i + len(op), False
    return toks


def _string(sql, i, q, cfg):
    j, n, buf = i + 1, len(sql), []
    esc = cfg["bs"] in ("mysql", "esc")
    while True:
        if j >= n:
            raise Denied("a string is not closed")
        c = sql[j]
        if esc and c == "\\" and j + 1 < n:
            nx = sql[j + 1]
            if nx in "%_":                                      # MySQL keeps \% and \_ as two characters (LIKE patterns)
                buf.append("\\")
            buf.append({"n": "\n", "t": "\t", "r": "\r", "0": "\0", "b": "\b", "Z": "\x1a"}.get(nx, nx))
            j += 2
            continue
        if c == q:
            if j + 1 < n and sql[j + 1] == q:
                buf.append(q)
                j += 2
                continue
            return "".join(buf), j + 1
        buf.append(c)
        j += 1


# ---------------------------------------------------------------- SQL: writing tokens again

def q_ident(name, cfg):
    o = cfg["out_iq"]
    if o == "[":
        return "[" + name.replace("]", "]]") + "]"
    if o == "`" and "`" in name and cfg["bs"] == "esc":
        raise Denied("a name with a backtick")
    return o + name.replace(o, o + o) + o


def q_string(v, cfg, pre=""):
    if pre in ("X", "B"):
        return pre + "'" + v + "'"
    bs = cfg["bs"]
    if "\\" in v:
        if bs == "reject":
            raise Denied("backslashes in strings are not supported on this connection type")
        if bs == "pg":
            return "E'" + v.replace("\\", "\\\\").replace("'", "\\'") + "'"
        if bs == "mysql":
            return pre + "'" + v.replace("\\", "\\\\").replace("'", "''") + "'"
        if bs == "esc":
            return pre + "'" + v.replace("\\", "\\\\").replace("'", "\\'") + "'"
    if bs == "esc":
        return pre + "'" + v.replace("'", "\\'") + "'"
    return pre + "'" + v.replace("'", "''") + "'"


def name_sql(name, cfg):
    """A real column / schema name (as the database reports it) written so the database reads that exact name."""
    s = str(name)
    fold = cfg["fold"]
    plain = SIMPLE.match(s) and s.lower() not in RESERVED and s.lower() not in NONFUNC and (
        (fold in ("lower", "upper") and s == s.lower()) or fold in ("ci", "cs"))
    return s if plain else q_ident(s, cfg)


def _tok_sql(t, cfg):
    if t.k == "s":
        return q_string(t.v, cfg, t.pre)
    if t.k == "q":
        return q_ident(t.v, cfg)
    return t.v


TIGHT_BEFORE = {")", "]", ",", ".", ";"}
TIGHT_AFTER = {"(", "[", "."}


def write(toks, repl, cfg):
    out, i, prev = [], 0, None
    while i < len(toks):
        if i in repl:
            end, text = repl[i]
            if out and prev not in TIGHT_AFTER:
                out.append(" ")
            out.append(text)
            prev, i = "x", end
            continue
        t = toks[i]
        s = _tok_sql(t, cfg)
        tight = (t.k == "o" and t.v in TIGHT_BEFORE) or (prev in TIGHT_AFTER and (prev != "." or t.k in ("w", "q") or t.v == "*")) \
            or (t.k == "o" and t.v == "(" and prev == "name") or (t.k == "o" and t.v == "[" and not t.sp)
        if out and not tight:
            out.append(" ")
        out.append(s)
        prev = t.v if t.k == "o" else "name" if t.k in ("w", "q") else "x"
        i += 1
    return "".join(out)


# ---------------------------------------------------------------- SQL: the checking parser

class _P:
    def __init__(self, toks, dialect, cfg, ctx):
        self.t, self.i, self.dialect, self.cfg, self.ctx = toks, 0, dialect, cfg, ctx
        self.refs = []                                  # (start, end, [name tokens]) of real tables
        self.funcs = FUNCS | {str(f).strip().lower() for f in ctx.get("functions") or [] if str(f).strip()}
        self.check_funcs = not ctx.get("full")
        self.implicit_rec = dialect in ("mssql", "oracle")
        self.steps = 0

    # -- token helpers
    def peek(self, k=0):
        j = self.i + k
        return self.t[j] if j < len(self.t) else None

    def is_w(self, *words, k=0):
        t = self.peek(k)
        return t is not None and t.k == "w" and t.up in words

    def is_o(self, v, k=0):
        t = self.peek(k)
        return t is not None and t.k == "o" and t.v == v

    def take(self):
        t = self.peek()
        self.i += 1
        return t

    def expect_o(self, v):
        if not self.is_o(v):
            self.fail("expected %r" % v)
        self.i += 1

    def expect_w(self, w):
        if not self.is_w(w):
            self.fail("expected %s" % w)
        self.i += 1

    def fail(self, why):
        t = self.peek()
        raise Denied("%s%s" % (why, (" near %r" % t.v) if t is not None else " at the end"))

    # -- statement
    def statement(self):
        t = self.peek()
        if t is None:
            raise Denied("an empty statement")
        if not (self.is_w("SELECT", "WITH", "VALUES") or self.is_o("(")):
            raise Denied("only reading statements (SELECT / WITH) run on a shared connection, not %s" % (t.v.upper() if t.k == "w" else repr(t.v)))
        self.query_expr([])
        if self.peek() is not None:
            self.fail("unexpected text")

    def query_expr(self, scope):
        if self.is_w("WITH"):
            scope = self.with_clause(scope)
        self.query_term(scope)
        while self.is_w(*SETOPS):
            self.take()
            if self.is_w("ALL", "DISTINCT"):
                self.take()
            self.query_term(scope)
        if self.is_w("ORDER", "LIMIT", "OFFSET", "FETCH"):
            self.expr(scope, set())

    def query_term(self, scope):
        if self.is_o("("):
            self.take()
            self.query_expr(scope)
            self.expect_o(")")
        elif self.is_w("SELECT"):
            self.select(scope)
        elif self.is_w("VALUES"):
            self.take()
            self.expr(scope, SETOPS | {"ORDER", "LIMIT", "OFFSET", "FETCH"})
        else:
            self.fail("expected SELECT")

    def with_clause(self, scope):
        self.expect_w("WITH")
        rec = False
        if self.is_w("RECURSIVE"):
            self.take()
            rec = True
        names = []
        while True:
            t = self.peek()
            if t is None or t.k not in ("w", "q") or (t.k == "w" and t.v.lower() in RESERVED):
                self.fail("expected a name for the WITH query")
            self.take()
            if self.is_o("("):
                self.idents()
            self.expect_w("AS")
            if self.is_w("NOT"):
                self.take()
            if self.is_w("MATERIALIZED"):
                self.take()
            self.expect_o("(")
            own = [t] if (rec or self.implicit_rec) else []
            self.query_expr(scope + [names + own])          # earlier names (and its own when recursive): later ones are tables there
            self.expect_o(")")
            names = names + [t]
            if self.is_o(","):
                self.take()
                continue
            break
        return scope + [names]

    def select(self, scope):
        self.expect_w("SELECT")
        self.expr(scope, SELECT_STOP)
        if self.is_w("INTO", "FOR"):
            self.fail("SELECT ... %s is not allowed" % self.peek().up)
        if self.is_w("FROM"):
            self.take()
            self.from_list(scope)
        while True:
            if self.is_w("WHERE", "HAVING", "QUALIFY"):
                self.take()
                self.expr(scope, SELECT_STOP)
            elif self.is_w("GROUP"):
                self.take()
                self.expect_w("BY")
                self.expr(scope, SELECT_STOP)
            elif self.is_w("WINDOW"):
                self.take()
                self.expr(scope, SELECT_STOP)
            else:
                break
        t = self.peek()
        if t is not None and not (t.k == "o" and t.v in (")", ";")) and not self.is_w("ORDER", "LIMIT", "OFFSET", "FETCH", *SETOPS):
            if self.is_w("TABLESAMPLE", "PIVOT", "UNPIVOT", "FINAL", "MATCH_RECOGNIZE", "SAMPLE", "PREWHERE", "CONNECT", "START", "MODEL"):
                raise Denied("%s is not supported through the data layer" % t.up)
            self.fail("unexpected text")

    # -- FROM
    def from_list(self, scope):
        self.factor(scope)
        while True:
            if self.is_o(","):
                self.take()
                self.factor(scope)
                continue
            j = self.join_kw()
            if not j:
                break
            self.factor(scope)
            if j == "apply":
                continue
            if self.is_w("ON"):
                self.take()
                self.expr(scope, SELECT_STOP | JOIN_STOP, comma_stops=True)
            elif self.is_w("USING"):
                self.take()
                self.idents()

    def join_kw(self):
        words = []
        while self.is_w(*JOIN_WORDS) and not self.is_o("(", 1):
            words.append(self.take().up)
        if self.is_w("JOIN", "STRAIGHT_JOIN"):
            self.take()
            return "join"
        if self.is_w("APPLY") and words and words[-1] in ("CROSS", "OUTER"):
            self.take()
            return "apply"
        if words:
            self.fail("expected JOIN")
        return None

    def looks_query(self):
        k = 1
        while self.is_o("(", k):
            k += 1
        return self.is_w("SELECT", "WITH", "VALUES", k=k)

    def factor(self, scope):
        while self.is_w("LATERAL", "ONLY"):
            self.take()
        t = self.peek()
        if t is None:
            self.fail("expected a table")
        if t.k == "o" and t.v == "(":
            if self.looks_query():
                self.take()
                self.query_expr(scope)
                self.expect_o(")")
            else:
                self.take()
                self.from_list(scope)
                self.expect_o(")")
        elif t.k in ("w", "q"):
            if t.k == "w" and t.v.lower() in RESERVED and t.v.lower() not in ("dual",):
                self.fail("expected a table")
            start = self.i
            parts = self.chain()
            if self.is_o("("):
                fn = ".".join(p.v for p in parts).lower()
                if len(parts) != 1 or fn not in TABLE_FUNCS and fn not in self.funcs - FUNCS:
                    raise Denied("the table function %s is not allowed through the data layer" % fn)
                self.paren(scope, fn)
            else:
                if len(parts) > 3:
                    raise Denied("%s: at most catalog.schema.table" % ".".join(p.v for p in parts))
                if not (len(parts) == 1 and any(self._same(parts[0], c) for level in scope for c in level)):
                    self.refs.append((start, self.i, parts))
        else:
            self.fail("expected a table")
        if self.is_w("AS"):
            self.take()
            a = self.peek()
            if a is None or a.k not in ("w", "q") or (a.k == "w" and a.v.lower() in RESERVED):
                self.fail("expected an alias")
            self.take()
            if self.is_o("("):
                self.idents()
        else:
            a = self.peek()
            if a is not None and (a.k == "q" or (a.k == "w" and a.v.lower() not in RESERVED and a.up not in JOIN_STOP)):
                self.take()
                if self.is_o("("):
                    self.idents()

    def _same(self, ref, cte):
        """Is table name REF surely the WITH query CTE (and never a real table)? Unsure -> no (the table is checked)."""
        if ref.k == "w" and cte.k == "w":
            return ref.v == cte.v if self.cfg["fold"] == "cs" else ref.v.lower() == cte.v.lower()
        if ref.k == "q" and cte.k == "q":
            return ref.v == cte.v
        return False

    def chain(self, star=False):
        parts = [self.take()]
        while self.is_o(".") and self.peek(1) is not None and self.peek(1).k in ("w", "q"):
            self.take()
            parts.append(self.take())
        if self.is_o(".") and star and self.is_o("*", 1):
            self.i += 2                                         # t.*
            return parts + [None]
        if self.is_o("."):
            self.fail("unexpected '.'")
        return parts

    def idents(self):
        self.expect_o("(")
        while True:
            t = self.take()
            if t is None or t.k not in ("w", "q"):
                self.fail("expected a column name")
            if self.is_o(","):
                self.take()
                continue
            break
        self.expect_o(")")

    # -- expressions: scanned, not understood; what matters is every SELECT is found, every function is checked, nothing hides a table
    def expr(self, scope, stop, comma_stops=False, from_ok=False):
        while True:
            t = self.peek()
            if t is None:
                return
            if t.k == "o":
                if t.v in (")", ";"):
                    return
                if t.v == "," and comma_stops:
                    return
                if t.v == "(":
                    self.paren(scope, None)
                    continue
                self.take()
                continue
            if t.k == "w":
                u = t.up
                if u == "WITHIN" and self.is_w("GROUP", k=1):          # percentile_cont(0.5) WITHIN GROUP (ORDER BY x)
                    self.i += 2
                    continue
                if u in stop and not (u in ("LEFT", "RIGHT") and self.is_o("(", 1)):
                    return
                if u in ("SELECT", "WITH", "VALUES"):
                    self.fail("a subquery needs parentheses")
                if u in ("FROM", "FOR") and not from_ok:
                    self.fail("unexpected %s" % u)
                if u in FORBIDDEN:
                    self.fail("%s is not allowed through the data layer" % u)
            if t.k in ("w", "q"):
                parts = self.chain(star=True)
                if parts[-1] is None:
                    continue
                if self.is_o("("):
                    word = parts[0].k == "w" and len(parts) == 1 and parts[0].v.lower() in NONFUNC
                    fn = ".".join(p.v for p in parts).lower()
                    if not word:
                        if self.check_funcs and fn not in self.funcs:
                            raise Denied("the function %s is not allowed through the data layer (the admin can allow it on the connection)" % fn)
                    self.paren(scope, fn if not word else None)
                continue
            self.take()

    def paren(self, scope, fn):
        self.steps += 1
        if self.steps > 20000:
            raise Denied("the statement is too deeply nested for the data layer")
        if self.looks_query():
            save, nrefs = self.i, len(self.refs)
            try:
                self.take()
                self.query_expr(scope)
                self.expect_o(")")
                return
            except Denied as first:
                self.i = save                                   # ((SELECT ...) + 1): an expression after all
                del self.refs[nrefs:]
                try:
                    self.expect_o("(")
                    self.expr(scope, set())
                    self.expect_o(")")
                    return
                except Denied:
                    raise first
        self.expect_o("(")
        self.expr(scope, set(), from_ok=fn in FROM_FUNCS)
        self.expect_o(")")


# ---------------------------------------------------------------- SQL: the rewrite

def mask_sql(kind, col, dialect, cfg, salt):
    k = str(kind or "redact")
    if k.lower().startswith("sql:"):
        return "(" + k[4:].replace("{col}", col) + ")"
    k = k.lower()
    if k == "null":
        return "NULL"
    s = q_string(salt or "", cfg)
    if k == "hash":
        f = {"postgresql": "md5({s} || CAST({c} AS VARCHAR))", "cockroachdb": "md5({s} || CAST({c} AS STRING))", "redshift": "md5({s} || CAST({c} AS VARCHAR))",
             "duckdb": "md5({s} || CAST({c} AS VARCHAR))", "sqlite": "aihub_md5({c})", "mysql": "MD5(CONCAT({s}, {c}))", "mariadb": "MD5(CONCAT({s}, {c}))",
             "mssql": "CONVERT(VARCHAR(32), HASHBYTES('MD5', CONCAT({s}, CAST({c} AS NVARCHAR(4000)))), 2)",
             "oracle": "RAWTOHEX(STANDARD_HASH({s} || TO_CHAR({c}), 'MD5'))", "trino": "to_hex(md5(to_utf8({s} || CAST({c} AS VARCHAR))))",
             "snowflake": "MD5({s} || CAST({c} AS VARCHAR))", "bigquery": "TO_HEX(MD5(CONCAT({s}, CAST({c} AS STRING))))",
             "databricks": "md5(concat({s}, CAST({c} AS STRING)))", "clickhouse": "hex(MD5(concat({s}, toString({c}))))"}.get(dialect)
        if f:
            return f.format(s=s, c=col)
    if k == "last4":
        f = {"postgresql": "'****' || RIGHT(CAST({c} AS VARCHAR), 4)", "cockroachdb": "'****' || RIGHT(CAST({c} AS STRING), 4)",
             "redshift": "'****' || RIGHT(CAST({c} AS VARCHAR), 4)", "duckdb": "'****' || RIGHT(CAST({c} AS VARCHAR), 4)",
             "snowflake": "'****' || RIGHT(CAST({c} AS VARCHAR), 4)", "sqlite": "'****' || substr(CAST({c} AS TEXT), -4)",
             "mysql": "CONCAT('****', RIGHT({c}, 4))", "mariadb": "CONCAT('****', RIGHT({c}, 4))", "mssql": "'****' + RIGHT(CAST({c} AS NVARCHAR(4000)), 4)",
             "oracle": "'****' || SUBSTR(TO_CHAR({c}), -4)", "trino": "'****' || substr(CAST({c} AS VARCHAR), -4)",
             "bigquery": "CONCAT('****', RIGHT(CAST({c} AS STRING), 4))", "databricks": "concat('****', right(CAST({c} AS STRING), 4))",
             "clickhouse": "concat('****', right(toString({c}), 4))"}.get(dialect)
        if f:
            return f.format(c=col)
    return "'****'"


def _filter_sql(where, cfg, ctx):
    user = q_string(str(ctx.get("user") or ""), cfg)
    gs = [q_string(str(g), cfg) for g in ctx.get("groups") or []]
    return where.replace("{user}", user).replace("{groups}", "(" + (", ".join(gs) if gs else "NULL") + ")")


def secure(sql, dialect, layer, ctx):
    """One statement -> the statement the database may run for LAYER (raises Denied). ctx: default_catalog, default_schema,
    columns_of(catalog, schema, table) -> [names] | None, user, groups, salt, functions (more allowed function names)."""
    return secure_script(sql, dialect, layer, ctx)[0] if sql.strip() else ""


def secure_script(sql, dialect, layer, ctx):
    """Several statements (split on ;) -> [secured statement]."""
    dname, cfg = dialect_of(dialect)
    if not isinstance(layer, Layer):
        layer = Layer(layer or {}, (layer or {}).get("name", "") if isinstance(layer, dict) else "")
    ctx = dict(ctx or {}, full=layer.full)
    toks = tokenize(str(sql or ""), cfg)
    stmts, cur = [], []
    for t in toks:
        if t.k == "o" and t.v == ";":
            if cur:
                stmts.append(cur)
            cur = []
        else:
            cur.append(t)
    if cur:
        stmts.append(cur)
    if not stmts:
        raise Denied("write a statement first")
    return [_secure_one(s, dname, cfg, layer, ctx) for s in stmts]


def _secure_one(toks, dname, cfg, layer, ctx):
    p = _P(toks, dname, cfg, ctx)
    p.statement()
    repl = {}
    dcat, dsch = str(ctx.get("default_catalog") or ""), str(ctx.get("default_schema") or "")
    cols_of = ctx.get("columns_of") or (lambda c, s, t: None)
    exact_cat = any(_spec(r["catalog"]) == 2 for r in layer.trules + layer.crules)
    emitted = set()
    for start, end, parts in p.refs:
        names = [x.v.lower() if x.k == "w" and cfg["fold"] in ("lower", "upper") else x.v for x in parts]      # as the database (and SQLAlchemy) name it
        cat, sch, tbl = ([dcat, dsch] + names)[-3:] if len(names) < 3 else names
        if len(names) == 2:
            cat = dcat
        if tbl.lower() == "dual" and len(names) == 1 and parts[0].k == "w" and dname in ("oracle", "mysql", "mariadb"):
            continue
        written = write(toks[start:end], {}, cfg)
        if len(names) == 1:
            if not dsch:
                raise Denied("write %s as schema.table (the connection has no default schema)" % tbl)
            written = name_sql(dsch, cfg) + "." + written           # the table the layer was checked for, whatever the search path says
        emitted.add((str(cat).lower(), str(sch).lower(), str(tbl).lower()))
        if layer.full:
            repl[start] = (end, written)
            continue
        if len(names) < 3 and not dcat and exact_cat:
            raise Denied("write %s as catalog.schema.table (the layer names catalogs)" % tbl)
        kind = layer.view(cat, sch, tbl, None)
        if kind is None:
            kind = layer.view(cat, sch, tbl, cols_of(cat, sch, tbl))
            if kind is None:
                raise Denied("the data layer cannot read the columns of %s.%s, so it cannot check them" % (sch, tbl))
        label = ".".join(x for x in (sch, tbl) if x)
        if kind[0] == "deny":
            raise Denied("you have no access to %s" % label)
        if kind[0] == "full":
            repl[start] = (end, written)
            continue
        sel = []
        for c, d in kind[1]:
            cs = name_sql(c, cfg)
            sel.append(cs if d["access"] == "allow" else "%s AS %s" % (mask_sql(d.get("mask"), cs, dname, cfg, ctx.get("salt")), cs))
        w = (" WHERE (%s)" % _filter_sql(kind[2], cfg, ctx)) if kind[2] else ""
        alias = "" if _has_alias(toks, end) else " " + write(toks[end - 1:end], {}, cfg)
        repl[start] = (end, "(SELECT %s FROM %s%s)%s" % (", ".join(sel), written, w, alias))
    out = write(toks, repl, cfg)
    if ctx.get("sqlglot", True):
        crosscheck(out, dname, emitted, dual=dname in ("oracle", "mysql", "mariadb"))
    return out


SQLGLOT = {"postgresql": "postgres", "cockroachdb": "postgres", "redshift": "redshift", "sqlite": "sqlite", "mysql": "mysql", "mariadb": "mysql",
           "mssql": "tsql", "oracle": "oracle", "trino": "trino", "duckdb": "duckdb", "snowflake": "snowflake", "bigquery": "bigquery",
           "databricks": "databricks", "clickhouse": "clickhouse"}


def sqlglot_version():
    try:
        import sqlglot
        return str(getattr(sqlglot, "__version__", "") or "installed")
    except Exception:
        return ""


def crosscheck(sql, dname, emitted, dual=False):
    """The second check (sqlglot, when installed): every real table of the REWRITTEN statement SQL must be in EMITTED, a set of (catalog, schema,
    table) the rewrite wrote (lower case). -> True when it ran, False when sqlglot is not installed. Raises Denied when they disagree."""
    try:
        import sqlglot
        from sqlglot import exp
        from sqlglot.optimizer.scope import traverse_scope
    except Exception:
        return False
    try:
        trees = [t for t in sqlglot.parse(sql, read=SQLGLOT.get(dname)) if t is not None]
    except Exception as e:
        raise Denied("the second check (sqlglot) cannot read the statement: %s" % (str(e).splitlines() or [""])[0][:200])
    for tree in trees:
        try:
            real = {id(v) for sc in traverse_scope(tree) for v in sc.sources.values() if isinstance(v, exp.Table)}
            scoped = True
        except Exception:                                       # sqlglot could not scope it: no table may be unqualified then
            real, scoped = set(), False
        ctes = {str(c.alias_or_name).lower() for c in tree.find_all(exp.CTE)}
        for t in tree.find_all(exp.Table):
            if not isinstance(t.this, exp.Identifier):          # a table function (already checked against the allow-list)
                continue
            name, db, cat = t.name.lower(), t.db.lower(), t.catalog.lower()
            if not db:                                          # the rewrite qualifies every real table: unqualified = a WITH name, or wrong
                if (dual and name == "dual") or (scoped and id(t) not in real and name in ctes):
                    continue
                raise Denied("the second check (sqlglot) reads %s as a table the data layer did not check" % name)
            if not any(db == e[1] and name == e[2] and (not cat or cat == e[0]) for e in emitted):
                raise Denied("the second check (sqlglot) found the table %s the data layer did not check" % ".".join(x for x in (cat, db, name) if x))
    return True


def _has_alias(toks, end):
    t = toks[end] if end < len(toks) else None
    if t is None:
        return False
    if t.k == "w" and t.up == "AS":
        return True
    return t.k == "q" or (t.k == "w" and t.v.lower() not in RESERVED and t.up not in JOIN_STOP)
