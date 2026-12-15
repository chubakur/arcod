// B353: the ClickHouse adapter for the Python kit, the port of
// olap-runtime.ts. The table list comes from the declared record types, so a
// body's column name is checked before a byte leaves the service, and the
// request shape (query params, insert_deduplication_token, FORMAT JSON) is the
// one Node and Go speak.
import type { OlapTable } from './olap.ts';
import { pythonLiteral } from './python-sql.ts';

export function pythonOlapSource(tables: OlapTable[]): string {
  const map: Record<string, Array<[string, string]>> = {};
  for (const table of tables) {
    map[table.name] = table.columns.map((column) => [column.name, column.type]);
  }
  const source = String.raw`

# ---------- olap (ClickHouse over HTTP 8123) ----------
OLAP_URL = (os.environ.get("CLICKHOUSE_URL") or os.environ.get("OLAP_URL") or "").rstrip("/")
OLAP_USER = os.environ.get("CLICKHOUSE_USER") or ""
OLAP_PASSWORD = os.environ.get("CLICKHOUSE_PASSWORD") or ""
try:
    OLAP_TIMEOUT_MS = int(os.environ.get("OLAP_TIMEOUT_MS") or 15000)
except ValueError:
    OLAP_TIMEOUT_MS = 15000
try:
    OLAP_MAX_ROWS = int(os.environ.get("OLAP_MAX_RESULT_ROWS") or 10000)
except ValueError:
    OLAP_MAX_ROWS = 10000
OLAP_TABLES = ${pythonLiteral(map)}
OLAP_METRICS = frozenset(("sum", "count", "avg", "min", "max"))
OLAP_OPERATORS = frozenset(("gt", "gte", "lt", "lte", "ne", "in", "contains"))
OLAP_SYMBOLS = {"gt": ">", "gte": ">=", "lt": "<", "lte": "<=", "ne": "!="}


def _olap_error(kind, message):
    raise ArcodioError(kind, message)


def _olap_quote(name):
    return '"' + str(name).replace('"', '') + '"'


def _olap_table(entity):
    key = "" if entity is None else str(entity)
    if key not in OLAP_TABLES:
        known = ", ".join(OLAP_TABLES.keys()) if OLAP_TABLES else "none"
        _olap_error("Invalid", "olap: table " + json.dumps(key) + " is not declared; declared: " + known)
    return OLAP_TABLES[key]


def _olap_param_text(value):
    if value is None:
        return ""
    if isinstance(value, bool):
        return "1" if value else "0"
    return str(value)


def _olap_request(sql, body, params, settings):
    if not OLAP_URL:
        _olap_error("Unavailable", "olap: CLICKHOUSE_URL is not set")
    query = []
    for key, value in (params or {}).items():
        query.append(("param_" + str(key), _olap_param_text(value)))
    for key, value in (settings or {}).items():
        query.append((str(key), str(value)))
    query.append(("query", str(sql)))
    url = OLAP_URL + "/?" + urlencode(query)
    headers = {}
    if OLAP_USER:
        headers["x-clickhouse-user"] = OLAP_USER
    if OLAP_PASSWORD:
        headers["x-clickhouse-key"] = OLAP_PASSWORD
    data = None if body is None else str(body).encode("utf-8")
    request = urllib.request.Request(url, data=data, headers=headers, method="POST")
    timeout = OLAP_TIMEOUT_MS / 1000.0
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.read().decode("utf-8", "replace")
    except ArcodioError:
        raise
    except urllib.error.HTTPError as error:
        text = error.read().decode("utf-8", "replace")
        _olap_error("Unavailable", "olap: ClickHouse answered " + str(error.code) + ": " + text[:300])
    except urllib.error.URLError as error:
        if isinstance(error.reason, TimeoutError) or "timed out" in str(error.reason).lower():
            _olap_error("Unavailable", "olap: timeout after " + str(OLAP_TIMEOUT_MS) + "ms")
        _olap_error("Unavailable", "olap: " + str(error.reason))
    except TimeoutError:
        _olap_error("Unavailable", "olap: timeout after " + str(OLAP_TIMEOUT_MS) + "ms")
    except OSError as error:
        _olap_error("Unavailable", "olap: " + str(error))


def _olap_datetime_text(value):
    text = str(value).replace("T", " ", 1)
    if text.endswith("Z"):
        text = text[:-1]
    return text


def _olap_row(entity, record):
    columns = _olap_table(entity)
    name_text = "" if entity is None else str(entity)
    if not isinstance(record, dict):
        _olap_error("Invalid", "olap: the record for " + name_text + " must be an object")
    known = {column[0] for column in columns}
    for key in record:
        if key not in known:
            declared = ", ".join(column[0] for column in columns)
            _olap_error("Invalid", "olap: column " + json.dumps(key) + " does not exist on " + name_text + "; declared: " + declared)
    row = {}
    for name, kind in columns:
        value = record.get(name)
        if value is None:
            if str(kind).startswith("Nullable("):
                row[name] = None
                continue
            _olap_error("Invalid", "olap: column " + json.dumps(name) + " of " + name_text + " has no value and is not nullable")
        if str(kind).startswith("DateTime") and isinstance(value, str) and "T" in value:
            row[name] = _olap_datetime_text(value)
        else:
            row[name] = value
    return row


def _olap_append_settings(options):
    if options is None:
        return {}
    if not isinstance(options, dict):
        _olap_error("Invalid", "olap: append options must be an object")
    for key in options:
        if key != "idempotencyKey":
            _olap_error("Invalid", "olap: append option " + json.dumps(key) + " does not exist; declared: idempotencyKey")
    token = options.get("idempotencyKey")
    if token is None:
        return {}
    if not isinstance(token, str) or len(token) == 0:
        _olap_error("Invalid", "olap: idempotencyKey must be a non-empty string")
    return {"insert_deduplicate": 1, "insert_deduplication_token": token}


def olapAppendMany(entity, records, options=None):
    if not isinstance(records, list):
        _olap_error("Invalid", "olap: appendMany takes a list of records")
    if len(records) == 0:
        return None
    rows = [_olap_row(entity, record) for record in records]
    body = "\n".join(json.dumps(row, separators=(",", ":"), ensure_ascii=False) for row in rows) + "\n"
    _olap_request("INSERT INTO " + _olap_quote(entity) + " FORMAT JSONEachRow", body, {}, _olap_append_settings(options))
    return None


def olapAppend(entity, record, options=None):
    row = _olap_row(entity, record)
    body = json.dumps(row, separators=(",", ":"), ensure_ascii=False) + "\n"
    _olap_request("INSERT INTO " + _olap_quote(entity) + " FORMAT JSONEachRow", body, {}, _olap_append_settings(options))
    return None


def _olap_select_sql(table, columns, query):
    by_name = {column[0]: column for column in columns}
    params = {}
    state = {"n": 0}

    def column_of(name):
        column = by_name.get(name)
        if column is None:
            declared = ", ".join(column[0] for column in columns)
            label = "undefined" if name is None else json.dumps(name)
            _olap_error("Invalid", "olap: unknown column " + label + " on " + table + "; declared: " + declared)
        return column

    def param(value, kind):
        state["n"] += 1
        key = "p" + str(state["n"])
        if str(kind).startswith("DateTime") and isinstance(value, str):
            params[key] = _olap_datetime_text(value)
        else:
            params[key] = _olap_param_text(value)
        return "{" + key + ":" + str(kind) + "}"

    conditions = []
    where = query.get("where") if isinstance(query.get("where"), dict) else {}
    for name, raw in where.items():
        column = column_of(name)
        ref = _olap_quote(column[0])
        if isinstance(raw, dict):
            for operator, value in raw.items():
                if operator not in OLAP_OPERATORS:
                    _olap_error("Invalid", "olap: unknown operator " + str(operator) + " on column " + str(name) + "; use gt, gte, lt, lte, ne, in or contains")
                if operator == "in":
                    items = value if isinstance(value, list) else [value]
                    if len(items) == 0:
                        conditions.append("0")
                        continue
                    conditions.append(ref + " IN (" + ", ".join(param(item, column[1]) for item in items) + ")")
                    continue
                if operator == "contains":
                    conditions.append("position(" + ref + ", " + param(value, column[1]) + ") > 0")
                    continue
                conditions.append(ref + " " + OLAP_SYMBOLS[operator] + " " + param(value, column[1]))
            continue
        if raw is None:
            conditions.append(ref + " IS NULL")
            continue
        conditions.append(ref + " = " + param(raw, column[1]))

    group_by = query.get("groupBy") if isinstance(query.get("groupBy"), list) else []
    group = [_olap_quote(column_of(name)[0]) for name in group_by]
    metrics = []
    raw_metrics = query.get("metrics") if isinstance(query.get("metrics"), list) else []
    for metric in raw_metrics:
        entry = metric if isinstance(metric, dict) else {}
        op = str(entry.get("op") or "").lower()
        if op not in OLAP_METRICS:
            label = json.dumps(entry["op"]) if "op" in entry else "undefined"
            _olap_error("Invalid", "olap: unknown metric " + label + "; use sum, count, avg, min or max")
        alias = str(entry.get("name")) if entry.get("name") else op
        if op == "count" and (not entry.get("field") or entry.get("distinct")):
            if entry.get("distinct"):
                field = column_of(entry.get("field") or "")[0]
                metrics.append("count(DISTINCT " + _olap_quote(field) + ") AS " + _olap_quote(alias))
            else:
                metrics.append("count(*) AS " + _olap_quote(alias))
            continue
        field = column_of(entry.get("field") or entry.get("name"))
        metrics.append(op + "(" + _olap_quote(field[0]) + ") AS " + _olap_quote(alias))

    parts = group + metrics
    sql = ["SELECT " + (", ".join(parts) if parts else "*"), "FROM " + _olap_quote(table)]
    if conditions:
        sql.append("WHERE " + " AND ".join(conditions))
    if group:
        sql.append("GROUP BY " + ", ".join(group))
    order = query.get("order")
    if order:
        bits = str(order).strip().split()
        column = column_of(bits[0] if bits else None)
        direction = "DESC" if len(bits) > 1 and bits[1].lower() == "desc" else "ASC"
        sql.append("ORDER BY " + _olap_quote(column[0]) + " " + direction)
    limit = query.get("limit")
    if limit is not None:
        try:
            number = float(limit)
        except (TypeError, ValueError):
            number = float("nan")
        if number != number or number in (float("inf"), float("-inf")) or int(number) <= 0:
            _olap_error("Invalid", "olap: limit must be a positive whole number")
        sql.append("LIMIT " + str(int(number)))
    sql.append("FORMAT JSON")
    return "\n".join(sql), params


def olapSelect(entity, query=None):
    columns = _olap_table(entity)
    built_sql, built_params = _olap_select_sql(str(entity), columns, query if isinstance(query, dict) else {})
    text = _olap_request(built_sql, None, built_params, {})
    try:
        parsed = json.loads(text)
    except ValueError:
        _olap_error("Unavailable", "olap: ClickHouse answered something other than JSON")
    if isinstance(parsed, dict) and isinstance(parsed.get("data"), list):
        return parsed["data"]
    return []


def olapSql(sql, params=None):
    trimmed = str("" if sql is None else sql).strip()
    while trimmed.endswith(";"):
        trimmed = trimmed[:-1]
    lower = trimmed.lower()
    allowed_head = False
    for word in ("select", "with"):
        if lower == word or (lower.startswith(word) and not (lower[len(word)].isalnum() or lower[len(word)] == "_")):
            allowed_head = True
            break
    if ";" in trimmed or not allowed_head:
        _olap_error("Invalid", "olap: raw sql accepts one read-only statement (SELECT or WITH)")
    settings = {"readonly": "1", "max_execution_time": "30", "max_result_rows": str(OLAP_MAX_ROWS)}
    text = _olap_request(trimmed, None, params if isinstance(params, dict) else {}, settings)
    try:
        parsed = json.loads(text)
    except ValueError:
        return []
    if isinstance(parsed, dict) and isinstance(parsed.get("data"), list):
        return parsed["data"]
    return []


def olapPing():
    _olap_request("SELECT 1", None, {}, {})
`;
  return source;
}
