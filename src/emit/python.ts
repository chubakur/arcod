// The Python port kit (B108): a second consumer of the contract IR. Routes,
// input kinds and success statuses are read from src/emit/contract.ts, so the
// Python service cannot drift from the Node and Go contracts; only the
// template is Python. The first slice is deliberately narrow — a body is a
// plain function `def <op>(input, io)`, the answer is its return value, and a
// declared error is raised as ArcError(name).
import type { ModuleNode, OpNode, ServiceNode } from '../ast.ts';
import { contractOps, successStatus, type ContractOp } from './contract.ts';

// Features the first Python kit does not carry. It refuses by name instead of
// generating a service that answers half the contract: a stub that 404s a
// declared op is worse than a build error that says what is missing.
export function pythonUnsupported(mod: ModuleNode, svc: ServiceNode): string[] {
  const names: string[] = [];
  for (const use of svc.uses) names.push('uses ' + use.alias + ': ' + use.capability.replace(/^arcod\.std\./, ''));
  if (mod.uis.length > 0) names.push('ui page');
  if (svc.roles.length > 0) names.push('roles');
  if (svc.sagas.length > 0) names.push('saga');
  if (svc.contract.some((op) => op.kind === 'job')) names.push('job');
  if (svc.contract.some((op) => op.auth)) names.push('auth');
  return [...new Set(names)];
}

function pathPattern(path: string): string {
  const parts = path.split('/').map((part) => {
    if (part.startsWith(':')) return '(?P<' + part.slice(1) + '>[^/]+)';
    return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  });
  return '^' + parts.join('/') + '$';
}

function pythonString(value: string): string {
  return JSON.stringify(value);
}

const ERROR_TABLE: Array<[string, number]> = [
  ['Invalid', 400], ['Unauthorized', 401], ['Forbidden', 403], ['NotFound', 404],
  ['Gone', 410], ['Conflict', 409], ['RateLimited', 429], ['Unavailable', 503],
  ['NotImplemented', 501],
];

function opEntries(mod: ModuleNode, svc: ServiceNode): ContractOp[] {
  return contractOps(mod, svc.contract).filter((op) => op.route !== null);
}

export function pythonMain(mod: ModuleNode, svc: ServiceNode, bodies: Record<string, string> = {}): string {
  const ops = opEntries(mod, svc);
  const status = new Map<string, number>();
  for (const op of svc.contract) if (op.kind === 'op') status.set(op.name, successStatus(op as OpNode));
  const lines: string[] = [];
  lines.push('#!/usr/bin/env python3');
  lines.push('# Code generated from ' + mod.file + ' by arcod. DO NOT EDIT.');
  lines.push('#');
  lines.push('# A body from impl/*.py replaces the stub below. It is a plain function');
  lines.push('# `def <op>(input, io)`: it returns the result value and raises');
  lines.push('# ArcError(name) for a declared error. io is None until a capability slice');
  lines.push('# lands; the body must not pretend it has one.');
  lines.push('import json');
  lines.push('import os');
  lines.push('import re');
  lines.push('import sys');
  lines.push('from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer');
  lines.push('from urllib.parse import parse_qs, unquote, urlparse');
  lines.push('');
  lines.push('ERROR_STATUS = {');
  for (const [name, code] of ERROR_TABLE) lines.push('    ' + pythonString(name) + ': ' + code + ',');
  lines.push('}');
  lines.push('');
  lines.push('');
  lines.push('class ArcError(Exception):');
  lines.push('    def __init__(self, name):');
  lines.push('        super().__init__(name)');
  lines.push('        self.name = name');
  lines.push('');
  if (ops.length === 0) lines.push('');
  for (const op of ops) {
    lines.push('');
    const body = bodies[op.name];
    if (body !== undefined) {
      lines.push(body.trimEnd());
      continue;
    }
    lines.push('def ' + op.name + '(input, io):');
    lines.push('    raise ArcError("NotImplemented")');
  }
  lines.push('');
  lines.push('ROUTES = [');
  for (const op of ops) lines.push('    (' + pythonString(op.route!.method) + ', re.compile(' + pythonString(pathPattern(op.route!.path)) + '), ' + pythonString(op.name) + '),');
  lines.push(']');
  lines.push('');
  lines.push('SUCCESS = {');
  for (const op of ops) lines.push('    ' + pythonString(op.name) + ': ' + (status.get(op.name) ?? 200) + ',');
  lines.push('}');
  lines.push('');
  lines.push('INPUT_KINDS = {');
  for (const op of ops) {
    const table = Object.entries(op.inputKinds);
    if (table.length === 0) continue;
    lines.push('    ' + pythonString(op.name) + ': {');
    for (const [name, kind] of table) lines.push('        ' + pythonString(name) + ': ' + pythonString(kind) + ',');
    lines.push('    },');
  }
  lines.push('}');
  lines.push('');
  lines.push('');
  lines.push('def coerce(kind, value):');
  lines.push('    if value is None:');
  lines.push('        return None');
  lines.push('    if kind == "int":');
  lines.push('        return int(value)');
  lines.push('    if kind in ("number", "decimal", "float"):');
  lines.push('        return float(value)');
  lines.push('    if kind == "bool":');
  lines.push('        if isinstance(value, bool):');
  lines.push('            return value');
  lines.push('        return str(value).lower() in ("true", "1", "yes")');
  lines.push('    return value');
  lines.push('');
  lines.push('');
  lines.push('def dispatch(name, values):');
  lines.push('    for field, kind in INPUT_KINDS.get(name, {}).items():');
  lines.push('        values[field] = coerce(kind, values.get(field))');
  lines.push('    return globals()[name](values, None)');
  lines.push('');
  lines.push('');
  lines.push('class Handler(BaseHTTPRequestHandler):');
  lines.push('    server_version = "arcod/python"');
  lines.push('');
  lines.push('    def do_GET(self):');
  lines.push('        self.route("GET")');
  lines.push('');
  lines.push('    def do_POST(self):');
  lines.push('        self.route("POST")');
  lines.push('');
  lines.push('    def do_PUT(self):');
  lines.push('        self.route("PUT")');
  lines.push('');
  lines.push('    def do_PATCH(self):');
  lines.push('        self.route("PATCH")');
  lines.push('');
  lines.push('    def do_DELETE(self):');
  lines.push('        self.route("DELETE")');
  lines.push('');
  lines.push('    def route(self, method):');
  lines.push('        parsed = urlparse(self.path)');
  lines.push('        path = unquote(parsed.path)');
  lines.push('        if method == "GET" and path == "/healthz":');
  lines.push('            return self.reply(200, {"status": "ok", "service": ' + pythonString(svc.name) + '})');
  lines.push('        for verb, pattern, name in ROUTES:');
  lines.push('            if verb != method:');
  lines.push('                continue');
  lines.push('            match = pattern.match(path)');
  lines.push('            if not match:');
  lines.push('                continue');
  lines.push('            values = match.groupdict()');
  lines.push('            for key, found in parse_qs(parsed.query).items():');
  lines.push('                values[key] = found[-1]');
  lines.push('            length = int(self.headers.get("content-length") or 0)');
  lines.push('            if length:');
  lines.push('                raw = self.rfile.read(length)');
  lines.push('                try:');
  lines.push('                    body = json.loads(raw or b"{}")');
  lines.push('                except ValueError:');
  lines.push('                    return self.reply(400, {"error": "Invalid", "message": "body is not JSON"})');
  lines.push('                if not isinstance(body, dict):');
  lines.push('                    return self.reply(400, {"error": "Invalid", "message": "body must be a JSON object"})');
  lines.push('                values.update(body)');
  lines.push('            try:');
  lines.push('                result = dispatch(name, values)');
  lines.push('            except ArcError as error:');
  lines.push('                name = error.name');
  lines.push('                return self.reply(ERROR_STATUS.get(name, 500), {"error": name, "message": name.lower()})');
  lines.push('            except Exception:');
  lines.push('                return self.reply(500, {"error": "Internal", "message": "internal error"})');
  lines.push('            return self.reply(SUCCESS.get(name, 200), result)');
  lines.push('        return self.reply(404, {"error": "NotFound", "message": "no such route"})');
  lines.push('');
  lines.push('    def reply(self, code, value):');
  lines.push('        raw = json.dumps(value).encode("utf-8")');
  lines.push('        self.send_response(code)');
  lines.push('        self.send_header("content-type", "application/json")');
  lines.push('        self.send_header("content-length", str(len(raw)))');
  lines.push('        self.end_headers()');
  lines.push('        self.wfile.write(raw)');
  lines.push('');
  lines.push('    def log_message(self, fmt, *args):');
  lines.push('        sys.stderr.write("arcod: " + (fmt % args) + "\\n")');
  lines.push('');
  lines.push('');
  lines.push('def main():');
  lines.push('    port = int(os.environ.get("PORT") or 3000)');
  lines.push('    server = ThreadingHTTPServer(("0.0.0.0", port), Handler)');
  lines.push('    print("arcod python service ' + svc.name + ' listening on " + str(port), file=sys.stderr)');
  lines.push('    server.serve_forever()');
  lines.push('');
  lines.push('');
  lines.push('if __name__ == "__main__":');
  lines.push('    main()');
  lines.push('');
  return lines.join('\n');
}

export function pythonDockerfile(): string {
  return [
    'FROM python:3.12-slim',
    'WORKDIR /app',
    'COPY main.py .',
    'EXPOSE 3000',
    'CMD ["python3", "main.py"]',
    '',
  ].join('\n');
}
