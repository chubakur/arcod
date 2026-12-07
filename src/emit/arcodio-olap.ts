// The analytical store of a Go service (B275 slice 2). The kit carries no
// modules — a Go build in CI runs without network — so this is the twin of the
// Node olap adapter (src/emit/olap-runtime.ts): INSERT ... FORMAT JSONEachRow
// over the ClickHouse HTTP interface, written by hand. The table list and the
// column types come from the model, so a column a body names but the record
// lacks is refused before any statement leaves the process, and a DateTime is
// written the way ClickHouse parses it.
import type { OlapTable } from './olap.ts';

// The Go table literal: model order, escaped names, typed columns. An empty
// list is a service whose olap bind names no record; olapRow then refuses
// every table by name, which is the same answer the Node adapter gives.
function tableLiteral(tables: OlapTable[]): string {
  if (tables.length === 0) return 'var olapTables = []OlapTable{}';
  const rows = tables.map((table) =>
    '\t{Name: ' + JSON.stringify(table.name) + ', Columns: []OlapColumn{' +
    table.columns.map((column) => '{Name: ' + JSON.stringify(column.name) + ', Type: ' + JSON.stringify(column.type) + '}').join(', ') +
    '}},',
  );
  return 'var olapTables = []OlapTable{\n' + rows.join('\n') + '\n}';
}

export function arcodioOlapSource(tables: OlapTable[]): string {
  return `// Code generated from the .arc model by arcod. DO NOT EDIT.
//
// Package arcodio: the ClickHouse half. io.OlapAppend/OlapAppendMany send the
// statement the Node runtime sends — INSERT INTO "Table" FORMAT JSONEachRow
// over HTTP 8123 — so one table serves a writer of either language, and the
// rollup a Node job selects finds the rows a Go service appended.
package arcodio

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"
)

// OlapColumn is one column of a declared table: the model name and the
// ClickHouse type the generated DDL gives it.
type OlapColumn struct {
	Name string
	Type string
}

// OlapTable is one table of the analytical store, in model order.
type OlapTable struct {
	Name    string
	Columns []OlapColumn
}

// olapTables is the table list of the model. A table the model never declared
// has no columns to check against, so a body naming it is refused by name
// instead of reaching ClickHouse and coming back with its own words.
${tableLiteral(tables)}

// OlapError is a refused append. Kind is the contract name the Node adapter
// uses (Invalid for a bad record, Unavailable for a store that cannot answer);
// the message carries the detail for the log and the dead letter.
type OlapError struct {
	Kind    string
	Message string
}

func (e *OlapError) Error() string { return e.Message }

// OlapOptions names a batch for ClickHouse's own dedup (B272): a retried job
// that appends the same token lands once, without a marker table.
type OlapOptions struct {
	IdempotencyKey string
}

// olapTimeout reads OLAP_TIMEOUT_MS the way the Node adapter does: 15s unless
// the deployment names another budget.
func olapTimeout() time.Duration {
	raw := os.Getenv("OLAP_TIMEOUT_MS")
	if raw == "" {
		return 15 * time.Second
	}
	ms, err := strconv.Atoi(raw)
	if err != nil || ms <= 0 {
		return 15 * time.Second
	}
	return time.Duration(ms) * time.Millisecond
}

// olapBaseURL is CLICKHOUSE_URL first, OLAP_URL second, as in Node.
func olapBaseURL() string {
	base := os.Getenv("CLICKHOUSE_URL")
	if base == "" {
		base = os.Getenv("OLAP_URL")
	}
	return strings.TrimRight(base, "/")
}

// olapQuote quotes a table name the way ClickHouse does: embedded double
// quotes are dropped, so nothing a body names can break out of the identifier.
func olapQuote(name string) string {
	quote := string(rune(34))
	return quote + strings.ReplaceAll(name, quote, "") + quote
}

// olapTableOf finds a declared table; the refusal lists the tables the model
// has, so a typo is a one-line fix rather than a ClickHouse error code.
func olapTableOf(entity string) (*OlapTable, error) {
	for index := range olapTables {
		if olapTables[index].Name == entity {
			return &olapTables[index], nil
		}
	}
	known := make([]string, 0, len(olapTables))
	for _, table := range olapTables {
		known = append(known, table.Name)
	}
	if len(known) == 0 {
		known = append(known, "none")
	}
	return nil, &OlapError{Kind: "Invalid", Message: "olap: table " + strconv.Quote(entity) + " is not declared; declared: " + strings.Join(known, ", ")}
}

// olapValue writes a DateTime the way JSONEachRow parses it: "2026-11-27
// 10:00:00", not ISO 8601. The same normalizer as the Node adapter, so a row
// written here is found by the filter written there (B139).
func olapValue(columnType string, value any) any {
	if !strings.HasPrefix(columnType, "DateTime") {
		return value
	}
	switch typed := value.(type) {
	case time.Time:
		return typed.UTC().Format("2006-01-02 15:04:05.000")
	case string:
		if !strings.Contains(typed, "T") {
			return typed
		}
		return strings.TrimSuffix(strings.Replace(typed, "T", " ", 1), "Z")
	}
	return value
}

// olapRow checks one record against the declared columns: an unknown key is a
// typo ClickHouse would reject in its own words, and a missing non-nullable
// column is the same mistake in the other direction.
func olapRow(entity string, record map[string]any) (map[string]any, error) {
	table, err := olapTableOf(entity)
	if err != nil {
		return nil, err
	}
	known := make(map[string]struct{}, len(table.Columns))
	for _, column := range table.Columns {
		known[column.Name] = struct{}{}
	}
	keys := make([]string, 0, len(record))
	for key := range record {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for _, key := range keys {
		if _, ok := known[key]; !ok {
			names := make([]string, 0, len(table.Columns))
			for _, column := range table.Columns {
				names = append(names, column.Name)
			}
			return nil, &OlapError{Kind: "Invalid", Message: "olap: column " + strconv.Quote(key) + " does not exist on " + entity + "; declared: " + strings.Join(names, ", ")}
		}
	}
	row := make(map[string]any, len(table.Columns))
	for _, column := range table.Columns {
		value, ok := record[column.Name]
		if !ok || value == nil {
			if strings.HasPrefix(column.Type, "Nullable(") {
				row[column.Name] = nil
				continue
			}
			return nil, &OlapError{Kind: "Invalid", Message: "olap: column " + strconv.Quote(column.Name) + " of " + entity + " has no value and is not nullable"}
		}
		row[column.Name] = olapValue(column.Type, value)
	}
	return row, nil
}

// olapInsert sends one statement with the settings the options name.
func (s *IO) olapInsert(entity, body string, options []OlapOptions) error {
	base := olapBaseURL()
	if base == "" {
		return &OlapError{Kind: "Unavailable", Message: "olap: CLICKHOUSE_URL is not set"}
	}
	if len(options) > 1 {
		return &OlapError{Kind: "Invalid", Message: "olap: append takes at most one options value"}
	}
	query := url.Values{}
	if len(options) == 1 {
		token := options[0].IdempotencyKey
		if token == "" {
			return &OlapError{Kind: "Invalid", Message: "olap: idempotencyKey must be a non-empty string"}
		}
		query.Set("insert_deduplicate", "1")
		query.Set("insert_deduplication_token", token)
	}
	query.Set("query", "INSERT INTO "+olapQuote(entity)+" FORMAT JSONEachRow")
	request, err := http.NewRequest(http.MethodPost, base+"/?"+query.Encode(), bytes.NewReader([]byte(body)))
	if err != nil {
		return &OlapError{Kind: "Unavailable", Message: "olap: " + err.Error()}
	}
	request.Header.Set("Content-Type", "application/x-ndjson")
	if user := os.Getenv("CLICKHOUSE_USER"); user != "" {
		request.Header.Set("x-clickhouse-user", user)
	}
	if password := os.Getenv("CLICKHOUSE_PASSWORD"); password != "" {
		request.Header.Set("x-clickhouse-key", password)
	}
	client := &http.Client{Timeout: olapTimeout()}
	response, err := client.Do(request)
	if err != nil {
		return &OlapError{Kind: "Unavailable", Message: "olap: " + err.Error()}
	}
	defer response.Body.Close()
	text, _ := io.ReadAll(io.LimitReader(response.Body, 4096))
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		message := string(text)
		if len(message) > 300 {
			message = message[:300]
		}
		return &OlapError{Kind: "Unavailable", Message: "olap: ClickHouse answered " + strconv.Itoa(response.StatusCode) + ": " + message}
	}
	return nil
}

// OlapAppend writes one row of a declared table.
func (s *IO) OlapAppend(entity string, record map[string]any, options ...OlapOptions) error {
	row, err := olapRow(entity, record)
	if err != nil {
		return err
	}
	line, err := json.Marshal(row)
	if err != nil {
		return &OlapError{Kind: "Invalid", Message: "olap: " + err.Error()}
	}
	return s.olapInsert(entity, string(line)+"\\n", options)
}

// OlapAppendMany writes a batch in one statement. Every row is checked before
// anything is sent, so one bad column refuses the whole batch instead of
// landing it half-written (B222).
func (s *IO) OlapAppendMany(entity string, records []map[string]any, options ...OlapOptions) error {
	if len(records) == 0 {
		return nil
	}
	var body bytes.Buffer
	for _, record := range records {
		row, err := olapRow(entity, record)
		if err != nil {
			return err
		}
		line, err := json.Marshal(row)
		if err != nil {
			return &OlapError{Kind: "Invalid", Message: "olap: " + err.Error()}
		}
		body.Write(line)
		body.WriteByte(10)
	}
	return s.olapInsert(entity, body.String(), options)
}
`;
}
