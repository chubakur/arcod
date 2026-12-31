import type {
  Arg, BindNode, BudgetNode, CapUse, Clause, DeployNode, EnumDecl, EnvironmentNode, ErrorDecl,
  ExampleNode, Expr, EffectsNode, IncludeNode, Loc, ModuleNode, OpNode, Param, RuleNode,
  ServiceNode, SagaNode, SagaStepNode, StatusOutcome, Stmt, TriggerNode, TypeArg, TypeDecl, TypeExpr,
  UiComponent, UiNode, UiProp, UiScreen, UiSlide,
  UseNode,
  WorkflowNode, WorkflowStepNode,
} from './ast.ts';
import { LexError, lex, locOf, type Token } from './lexer.ts';

export class ParseError extends Error {
  loc: Loc;

  constructor(message: string, loc: Loc) {
    super(message);
    this.name = 'ParseError';
    this.loc = loc;
  }
}

// The step clause has three accepted spellings but one name in the AST; the
// comment anchors use the name fmt prints, so a comment cannot depend on
// whether the author wrote `onFail` or `on_fail`.
function canonicalStepClause(key: string): string {
  return key === 'onfail' || key === 'on_fail' ? 'onFail' : key;
}

export function parse(source: string, file = '<input>'): ModuleNode {
  try {
    return new Parser(source, file).parseModule();
  } catch (error) {
    // A lexer failure is still a parse failure for the caller: one error type,
    // one location, so the CLI prints file:line:col and the LSP draws a range
    // instead of a stack trace or an empty diagnostics list.
    if (error instanceof LexError) {
      throw new ParseError(error.message, {
        line: error.line,
        col: error.col,
        endLine: error.line,
        endCol: error.col + 1,
        offset: error.offset,
        end: error.offset + 1,
      });
    }
    throw error;
  }
}

const CLAUSE_START = new Set([
  'pre', 'post', 'on', 'errors', 'route', 'file', 'schedule', 'idempotent', 'since', 'side', 'timeout', 'every', 'cron',
]);

class Parser {
  private tokens: Token[];
  private pos = 0;
  private source: string;
  private file: string;

  constructor(source: string, file: string) {
    this.source = source;
    this.file = file;
    this.tokens = lex(source);
  }

  parseModule(): ModuleNode {
    const start = this.peek();
    this.expect('module');
    // B396: a vendored module name is dotted (`shared.orders`, as in
    // arcod.lock and `use module shared.orders`), so the header reads a
    // qualified name rather than one identifier.
    const name = this.parseQName();
    let version = '0.0.0';
    let versionLoc: Loc | undefined;
    if (this.peek().kind === 'version') {
      const token = this.next();
      version = token.value;
      versionLoc = this.loc(token, token);
    }

    const meta: Record<string, string> = {};
    let metaLoc: ModuleNode['metaLoc'];
    let metaEntryLocs: Loc[] = [];
    let metaClose: ModuleNode['metaClose'];
    this.expect('{');
    let sawMeta = false;
    while (!this.is('}')) {
      if (this.peek().kind === 'eof') this.error('unexpected end of file: missing closing `}` for the module header');
      if (this.accept('meta')) {
        // One header carries one meta block: a second one would merge silently,
        // and a repeated key inside it would win silently.
        if (sawMeta) this.error('duplicate `meta` block in the module header');
        sawMeta = true;
        const parsed = this.parseMeta();
        Object.assign(meta, parsed.values);
        metaLoc = parsed.loc;
        metaEntryLocs = parsed.locs;
        metaClose = parsed.close;
        continue;
      }
      // The header braces hold meta only. Skipping anything else would turn a
      // declaration written one brace too deep into a no-op that check calls
      // clean, which is the worst possible answer for a typo.
      this.error('unexpected token ' + this.describe(this.peek()) +
        ' in the module header: only `meta { ... }` goes inside the braces, declarations go after the closing `}`');
    }
    const end = this.expect('}');

    const mod: ModuleNode = {
      kind: 'module', name, version, versionLoc, meta, metaLoc, metaEntryLocs, metaClose, uses: [], includes: [], types: [], errors: [], enums: [],
      services: [], workflows: [], environments: [], uis: [], file: this.file, source: this.source,
      loc: this.loc(start, end),
    };

    while (this.peek().kind !== 'eof') {
      if (this.accept('use')) { mod.uses.push(this.parseUse()); continue; }
      if (this.is('include')) { mod.includes!.push(this.parseInclude()); continue; }
      if (this.is('type')) { mod.types.push(this.parseTypeDecl()); continue; }
      if (this.is('error')) { mod.errors.push(this.parseErrorDecl()); continue; }
      if (this.is('enum')) { mod.enums.push(this.parseEnumDecl()); continue; }
      if (this.is('service')) { mod.services.push(this.parseService(false)); continue; }
      if (this.is('external')) { this.next(); mod.services.push(this.parseService(true)); continue; }
      if (this.is('workflow')) { mod.workflows.push(this.parseWorkflow()); continue; }
      if (this.is('environment')) { mod.environments.push(this.parseEnvironment()); continue; }
      if (this.is('ui')) { mod.uis.push(this.parseUi()); continue; }
      if (this.is('unknown')) this.error('`unknown` is not supported in v0.1 — declare the concrete type/service instead');
      if (this.is('policy')) this.error('`policy` is not supported in v0.1 — use `roles:`/`owner:`/`auth` clauses');
      if (this.is('change')) this.error('`change` is not supported in v0.1 — the module version records change');
      this.error('unexpected top-level token ' + this.describe(this.peek()));
    }

    return mod;
  }

  private parseMeta(): { values: Record<string, string>; locs: Loc[]; loc: Loc; close: Loc } {
    const values: Record<string, string> = {};
    const locs: Loc[] = [];
    const open = this.expect('{');
    while (!this.is('}')) {
      const keyTok = this.expectIdent('meta key');
      this.expect(':');
      if (Object.hasOwn(values, keyTok.value)) {
        throw new ParseError('duplicate meta key ' + JSON.stringify(keyTok.value), locOf(keyTok));
      }
      const tok = this.next();
      values[keyTok.value] = tok.value;
      locs.push(locOf(keyTok));
      this.accept(',');
      this.accept(';');
    }
    const close = this.expect('}');
    const loc = locOf(open);
    return { values, locs, loc: { ...loc, endLine: close.line, endCol: close.col, end: close.end }, close: locOf(close) };
  }

  private parseUse(): UseNode {
    const start = this.tokens[this.pos - 1];
    const what = this.expectIdent('module or capability').value;
    if (what !== 'module' && what !== 'capability') this.error('expected module or capability');
    const name = this.parseQName();
    let version: string | undefined;
    if (this.peek().kind === 'version') version = this.next().value;
    return { kind: 'use', what: what as 'module' | 'capability', name, version, loc: this.loc(start, this.prev()) };
  }

  private parseInclude(): IncludeNode {
    const start = this.expect('include');
    const tok = this.peek();
    if (tok.kind !== 'string') this.error('include takes a quoted path, for example include "./billing.arc"');
    this.next();
    // One path per line: two on a line would join files the line table cannot
    // tell apart, and the loader reads one include per line.
    if (this.peek().kind !== 'eof' && this.peek().line === tok.line) {
      this.error('include takes one path per line');
    }
    return { kind: 'include', path: tok.value, loc: this.loc(start, this.prev()) };
  }

  private parseTypeDecl(): TypeDecl {
    const start = this.expect('type');
    const name = this.expectIdent('type name').value;
    this.expect('=');
    const type = this.parseTypeExpr();
    return { kind: 'type', name, type, loc: this.loc(start, this.prev()) };
  }

  private parseErrorDecl(): ErrorDecl {
    const start = this.expect('error');
    const name = this.expectIdent('error name').value;
    // B212: `error Locked status 423` — the status a module's own error
    // answers with. A 3-digit code only: the built-in table stays the default.
    let status: number | null = null;
    if (this.accept('status')) {
      const code = this.parseIntLiteral('error status');
      if (!Number.isInteger(code) || code < 400 || code > 599) {
        this.error('error status must be an http error code between 400 and 599');
      }
      status = code;
    }
    let fields: Param[] = [];
    if (this.accept('{')) {
      while (!this.is('}')) {
        fields.push(this.parseParam());
        this.accept(',');
      }
      this.expect('}');
    }
    return { kind: 'error', name, status, fields, loc: this.loc(start, this.prev()) };
  }

  private parseEnumDecl(): EnumDecl {
    const start = this.expect('enum');
    const name = this.expectIdent('enum name').value;
    this.expect('{');
    const values: string[] = [];
    const valueLocs: Loc[] = [];
    while (!this.is('}')) {
      const token = this.expectIdent('enum value');
      values.push(token.value);
      valueLocs.push(locOf(token));
      this.accept(',');
    }
    this.expect('}');
    return { kind: 'enum', name, values, valueLocs, loc: this.loc(start, this.prev()) };
  }

  private parseTypeExpr(): TypeExpr {
    const first = this.parseTypePrimary();
    if (!this.is('|')) return first;
    const variants = [first];
    while (this.accept('|')) variants.push(this.parseTypePrimary());
    return { kind: 'union', variants, loc: this.loc2(first.loc, variants[variants.length - 1].loc) };
  }

  private parseTypePrimary(): TypeExpr {
    const start = this.peek();
    let type: TypeExpr;

    if (this.accept('{')) {
      const fields: Param[] = [];
      while (!this.is('}')) {
        fields.push(this.parseParam());
        this.accept(',');
      }
      const end = this.expect('}');
      type = { kind: 'record', fields, loc: this.loc(start, end) };
    } else if (this.accept('(')) {
      type = this.parseTypeExpr();
      this.expect(')');
    } else {
      const name = this.parseQName();
      const args: TypeArg[] = [];
      if (this.accept('<')) {
        while (!this.is('>')) {
          const argStart = this.peek();
          args.push({ value: this.parseTypeExpr(), isType: true, loc: locOf(argStart) });
          this.accept(',');
        }
        this.expect('>');
      }
      if (this.accept('(')) {
        while (!this.is(')')) {
          const argStart = this.peek();
          if (this.peek().kind === 'ident' && this.peek(1).value === ':') {
            const argName = this.next().value;
            this.expect(':');
            args.push({ name: argName, value: this.parseArgValue(), loc: locOf(argStart) });
          } else {
            args.push({ value: this.parseArgValue(), loc: locOf(argStart) });
          }
          this.accept(',');
        }
        this.expect(')');
      }
      type = { kind: 'named', name, args, loc: this.loc(start, this.prev()) };
    }

    while (this.accept('?')) {
      type = { kind: 'optional', inner: type, loc: this.loc(start, this.prev()) };
    }
    return type;
  }

  // A signed literal is already a number, not an expression: `number(min: -10)`
  // and `int(max: -1)` are bounds check and emitters read as literals (A087).
  private parseArgValue(): Expr {
    const minus = this.peek();
    if (minus.kind === 'punct' && minus.value === '-' && this.peek(1).kind === 'number') return this.parseSignedNumber();
    return this.parseExpr();
  }

  // A negative bound (`number(min: -10)`) is a literal number, not a unary
  // expression: check reads bounds as literal values (A087) and adopt emits a
  // negative minimum for any document that states one.
  private parseSignedNumber(): Expr {
    const minus = this.next();
    const num = this.next();
    return { kind: 'literal', value: -Number(num.value), raw: '-' + String(num.value), loc: this.loc(minus, num) };
  }

  private parseParam(): Param {
    const start = this.peek();
    const name = this.expectIdent('parameter name').value;
    this.expect(':');
    const type = this.parseTypeExpr();
    let def: Expr | undefined;
    if (this.accept('=')) def = this.parseExpr();
    return { name, type, default: def, loc: this.loc(start, this.prev()) };
  }

  private parseService(external: boolean): ServiceNode {
    const start = this.expect('service');
    const name = this.expectIdent('service name').value;
    let impl = 'lib';
    if (this.accept(':')) impl = this.parseQName();
    this.expect('{');

    const svc: ServiceNode = {
      kind: 'service', name, impl, external, meta: {}, uses: [], contract: [], sagas: [],
      rules: [], effects: null, examples: [], budget: null, roles: [], loc: locOf(start),
    };

    const closeBlock = (key: 'contract' | 'rules' | 'effects' | 'examples' | 'budget'): void => {
      (svc.blockCloses ??= {})[key] = locOf(this.prev());
    };

    while (!this.is('}')) {
      if (this.accept('meta')) {
        const parsedMeta = this.parseMeta();
        Object.assign(svc.meta, parsedMeta.values);
        svc.metaLoc = parsedMeta.loc;
        svc.metaEntryLocs = parsedMeta.locs;
        svc.metaClose = parsedMeta.close;
        continue;
      }
      if (this.accept('uses')) { svc.uses.push(this.parseCapUse()); continue; }
      if (this.is('contract')) {
        (svc.blockOpens ??= {}).contract = locOf(this.next());
        this.parseContract(svc);
        closeBlock('contract');
        continue;
      }
      if (this.is('language')) {
        svc.languageLoc = locOf(this.next());
        this.expect(':');
        svc.language = this.expectIdent('language name').value;
        continue;
      }
      if (this.is('migrations')) {
        svc.migrationsLoc = locOf(this.next());
        this.expect(':');
        svc.migrations = this.expectIdent('migrations mode').value;
        if (svc.migrations !== 'manual' && svc.migrations !== 'auto') {
          this.error('migrations expects manual or auto, got ' + svc.migrations);
        }
        continue;
      }
      if (this.is('roles')) {
        svc.rolesLoc = locOf(this.next());
        this.expect(':');
        while (true) {
          svc.roles.push(this.expectIdent('role name').value);
          if (!this.accept(',')) break;
        }
        continue;
      }
      if (this.is('rules')) {
        (svc.blockOpens ??= {}).rules = locOf(this.next());
        this.parseRules(svc);
        closeBlock('rules');
        continue;
      }
      if (this.accept('effects')) { svc.effects = this.parseEffects(); closeBlock('effects'); continue; }
      if (this.is('examples')) {
        (svc.blockOpens ??= {}).examples = locOf(this.next());
        this.parseExamples(svc);
        closeBlock('examples');
        continue;
      }
      if (this.is('saga')) { this.next(); svc.sagas.push(this.parseSaga()); continue; }
      if (this.accept('budget')) { svc.budget = this.parseBudget(); closeBlock('budget'); continue; }
      if (this.is('lifecycle')) this.error('`lifecycle` is not supported in v0.1');
      if (this.is('hint')) this.error('`hint` is not supported in v0.1 — the contract is the prompt');
      if (this.is('impl')) this.error('`impl` blocks are not supported in v0.1 — bodies live in impl/*.mjs');
      if (this.is('unknown')) this.error('`unknown` is not supported in v0.1');
      this.error('unexpected member ' + this.describe(this.peek()));
    }
    const end = this.expect('}');
    svc.loc = this.loc(start, end);
    return svc;
  }

  private parseCapUse(): CapUse {
    const start = this.peek();
    const alias = this.expectIdent('alias').value;
    this.expect(':');
    const capability = this.parseQName();
    const params: Record<string, Expr> = {};
    if (this.accept('(')) {
      while (!this.is(')')) {
        const key = this.expectIdent('capability parameter').value;
        // `kv(ttl)` used to parse the name and drop it: the default applied
        // silently, as if the value had been written. A parameter is a pair.
        if (!this.accept(':')) this.error('capability parameter ' + JSON.stringify(key) + ' needs a value: write ' + key + ': …');
        params[key] = this.parseExpr();
        this.accept(',');
      }
      this.expect(')');
    }
    return { kind: 'uses', alias, capability, params, loc: this.loc(start, this.prev()) };
  }

  private parseContract(svc: ServiceNode): void {
    this.expect('{');
    while (!this.is('}')) {
      const internal = this.accept('internal');
      const isPublic = this.accept('public');
      if (internal && isPublic) this.error('`internal` and `public` are mutually exclusive: an internal op has no route');
      const auth = this.accept('auth');
      if (internal && auth) this.error('`internal` and `auth` are mutually exclusive: an internal op is called in-process, where no actor arrives');
      // A stream guard is an auth op that runs during the websocket handshake:
      // it is not reachable over http, so it has no route and cannot be public.
      const streamGuard = this.accept('stream');
      if (streamGuard && !auth) this.error('`stream` guard needs an actor: write `auth stream op`');
      const transactional = this.accept('transactional');
      if (isPublic && auth) this.error('public and auth are mutually exclusive');
      if (this.is('op')) {
        this.next();
        const op = this.parseOp('op', isPublic, auth, transactional, streamGuard);
        if (internal && transactional) this.error('`transactional` belongs on a routed op: an internal op runs in-process, so the transaction would wrap nothing');
        if (internal) op.internal = true;
        svc.contract.push(op);
        continue;
      }
      if (this.is('job')) {
        if (streamGuard) this.error('`stream` belongs on an op: a job body does not answer a handshake');
        if (transactional) this.error('`transactional` belongs on an op: a job body runs outside the store gate of a request');
        this.next();
        svc.contract.push(this.parseOp('job', false, false, false));
        continue;
      }
      this.error('expected op or job, got ' + this.describe(this.peek()));
    }
    this.expect('}');
  }

  private parseOp(kind: 'op' | 'job', isPublic: boolean, auth: boolean, transactional: boolean, streamGuard = false): OpNode {
    const start = this.prev();
    const name = this.expectIdent('operation name').value;
    const params = this.parseParams();
    let returns: TypeExpr | null = null;
    if (this.accept('->')) returns = this.parseTypeExpr();
    const clauses: Clause[] = [];
    this.expect('{');
    while (!this.is('}')) {
      if (this.accept(';')) continue;
      if (this.is('idempotent')) this.error('`idempotent` is not supported in v0.1 — retry semantics come from `job { retry: n }` and `saga`');
      const key = this.expectIdent('clause').value;
      if (key === 'on') {
        if (this.accept('error')) {
          const error = this.expectIdent('error name').value;
          this.expect(':');
          clauses.push({ kind: 'onerror', error, expr: this.parseExpr(), loc: locOf(this.prev()) });
          continue;
        }
        // `on: alias.topic` — a job consumes this queue topic. Not an
        // expression: the consumer is wired by the runtime, not the body.
        // `on failure: <op>` -- the operation a failed saga calls after it
        // compensated (B149). It is a name, not an expression: the runtime
        // hands it { step, error }.
        if (this.accept('failure')) {
          this.expect(':');
          const hook = this.expectIdent('failure hook operation');
          if (this.accept('.')) this.error('on failure expects an own operation, not ' + hook.value + '.<op>');
          clauses.push({ kind: 'failure', op: hook.value, loc: locOf(hook) });
          continue;
        }
        this.expect(':');
        const alias = this.expectIdent('queue alias').value;
        this.expect('.');
        const topic = this.expectIdent('topic').value;
        clauses.push({ kind: 'consume', source: alias + '.' + topic, loc: locOf(this.prev()) });
        continue;
      }
      if (key === 'retry') {
        this.expect(':');
        const tok = this.next();
        const value = Number(tok.value);
        if (!Number.isInteger(value) || value < 0) this.error('retry expects a non-negative integer');
        clauses.push({ kind: 'retry', value, loc: locOf(tok) });
        continue;
      }
      // `saga: name` — a job that drives a declared saga instead of a body.
      if (key === 'saga') {
        this.expect(':');
        clauses.push({ kind: 'saga', name: this.expectIdent('saga name').value, loc: locOf(this.prev()) });
        continue;
      }
      if (key === 'pre' || key === 'post') {
        this.expect(':');
        clauses.push({ kind: key, expr: this.parseExpr(), loc: locOf(this.prev()) });
        continue;
      }
      if (key === 'effects') {
        this.expect(':');
        const effects: string[] = [];
        // `effects: none` mirrors `errors: none`: an operation that reaches no
        // capability says so explicitly instead of omitting the clause. It is
        // an empty allow-list, not a missing one, so A044 still refuses every
        // io.* call. Before this the parser read `none` as an alias and died on
        // the next token with "expected '.', got ...".
        if (this.is('none')) {
          this.next();
        } else {
          while (true) {
            const alias = this.expectIdent('effect alias').value;
            this.expect('.');
            const effect = this.expectIdent('effect name').value;
            effects.push(alias + '.' + effect);
            if (!this.accept(',')) break;
          }
        }
        clauses.push({ kind: 'effects', names: effects, loc: locOf(this.prev()) });
        continue;
      }
      if (key === 'errors') {
        this.expect(':');
        const names: string[] = [];
        if (this.is('none')) { this.next(); }
        else {
          while (true) {
            names.push(this.expectIdent('error name').value);
            if (!this.accept(',')) break;
          }
        }
        clauses.push({ kind: 'errors', names, loc: locOf(this.prev()) });
        continue;
      }
      if (key === 'roles') {
        this.expect(':');
        const names: string[] = [];
        while (true) {
          names.push(this.expectIdent('role name').value);
          if (!this.accept(',')) break;
        }
        clauses.push({ kind: 'roles', names, loc: locOf(this.prev()) });
        continue;
      }
      if (key === 'owner') {
        this.expect(':');
        const param = this.expectIdent('parameter name').value;
        clauses.push({ kind: 'owner', param, loc: locOf(this.prev()) });
        continue;
      }
      if (key === 'schedule') this.error('`schedule` on an operation is not supported in v0.1 — use a `workflow` trigger');
      if (key === 'since') this.error('`since` on an operation is not supported in v0.1 — module `meta { since: ... }` carries the version');
      if (key === 'route') {
        this.expect(':');
        const tok = this.next();
        clauses.push({ kind: key, value: tok.value, loc: locOf(tok) });
        continue;
      }
      if (key === 'file') {
        this.expect(':');
        const typeTok = this.next();
        if (typeTok.kind !== 'string') this.error('file expects a quoted media type, e.g. file: "text/csv", "report.csv"');
        const contentType = String(typeTok.value);
        // RFC 9110 media type: type/subtype plus optional ;name=value
        // parameters. A charset is part of the answer (`text/plain;
        // charset=utf-8`), not a typo, and the emitter writes the whole string
        // into Content-Type (B148). The gap around `;` is OWS, which is SP and
        // HTAB only: `\n` in a quoted spec string is a real newline, and an
        // escaped newline used to pass this gate and then throw
        // ERR_INVALID_CHAR in the generated service's writeHead (B163).
        if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+(?:[ \t]*;[ \t]*[a-z0-9!#$&^_.+-]+=(?:"[^"\r\n]*"|[a-z0-9!#$&^_.+-]+))*$/i.test(contentType)) {
          this.error('file: media type must look like text/csv, application/octet-stream or text/plain; charset=utf-8');
        }
        if (!this.accept(',')) this.error('file also names the download file, e.g. file: "text/csv", "report.csv"');
        const nameTok = this.next();
        if (nameTok.kind !== 'string' || String(nameTok.value).trim() === '') {
          this.error('file: filename must be a quoted non-empty string');
        }
        clauses.push({ kind: 'file', contentType, filename: String(nameTok.value), loc: locOf(typeTok) });
        continue;
      }
      if (key === 'status') {
        this.expect(':');
        // `status: 200` is one unnamed outcome; `status: created 201, existed 200`
        // names each successful answer so the body can pick one (B94).
        const outcomes: StatusOutcome[] = [];
        const start = this.peek();
        do {
          const first = this.next();
          let name: string | null = null;
          let codeTok = first;
          if (first.kind === 'ident') {
            name = String(first.value);
            codeTok = this.next();
          }
          if (codeTok.kind !== 'number') {
            this.error('status expects a code or a named outcome, e.g. status: 200 or status: created 201, existed 200');
          }
          const value = Number(codeTok.value);
          if (!Number.isInteger(value) || value < 100 || value > 599) {
            this.error('status expects an HTTP status code, e.g. status: 200');
          }
          outcomes.push({ name, value });
        } while (this.accept(','));
        clauses.push({ kind: 'status', outcomes, loc: locOf(start) });
        continue;
      }
      // `relay: status` — the transport code is the result's own status field
      // (B207). Only `status` is a value: a relay can repeat the code, not
      // invent one, and any other word would promise behaviour no emitter has.
      if (key === 'relay') {
        this.expect(':');
        const tok = this.next();
        if (tok.kind !== 'ident' || String(tok.value) !== 'status') {
          this.error('relay expects `status`: the transport code is the result field status, e.g. relay: status');
        }
        clauses.push({ kind: 'relay', value: 'status', loc: locOf(tok) });
        continue;
      }
      if (key === 'every') {
        if (kind !== 'job') this.error('`every` belongs on a job: job tick() { every: 30s }');
        this.expect(':');
        const expr = this.parseExpr();
        if (expr.kind !== 'duration') this.error('every expects a duration, e.g. every: 30s');
        clauses.push({ kind: 'every', value: expr.value, unit: expr.unit, loc: expr.loc });
        continue;
      }
      if (key === 'cron') {
        if (kind !== 'job') this.error('`cron` belongs on a job: job tick() { cron: "0 3 * * *" }');
        this.expect(':');
        const tok = this.next();
        if (tok.kind !== 'string') this.error('cron expects a quoted five-field expression, e.g. cron: "0 3 * * *"');
        clauses.push({ kind: 'cron', value: String(tok.value), loc: locOf(tok) });
        continue;
      }
      if (key === 'set') this.error('`set` on an operation is not supported in v0.1 — the change belongs in the operation body (impl/<op>.mjs) or in `post`');
      this.error('unknown op clause ' + JSON.stringify(key));
    }
    const end = this.expect('}');
    return { kind, name, transactional, isPublic, auth, streamGuard, params, returns, clauses, loc: this.loc(start, end) };
  }

  private parseParams(): Param[] {
    const params: Param[] = [];
    this.expect('(');
    while (!this.is(')')) {
      params.push(this.parseParam());
      this.accept(',');
    }
    this.expect(')');
    return params;
  }

  private parseRules(svc: ServiceNode): void {
    this.expect('{');
    while (!this.is('}')) {
      if (this.accept('invariant')) {
        const name = this.parseQName();
        this.expect(':');
        const expr = this.parseExpr();
        svc.rules.push({ kind: 'invariant', name, expr, loc: locOf(this.prev()) });
        continue;
      }
      if (this.accept('atomic')) {
        const name = this.parseQName();
        this.expect('{');
        const steps: string[] = [];
        while (!this.is('}')) {
          steps.push(this.expectIdent('step').value);
          this.accept(';');
          this.accept(',');
        }
        this.expect('}');
        svc.rules.push({ kind: 'atomic', name, steps, loc: locOf(this.prev()) });
        continue;
      }
      if (this.accept('ordering')) {
        this.expect('{');
        const pairs: Array<[string, string]> = [];
        while (!this.is('}')) {
          const a = this.expectIdent('operation').value;
          this.expect('before');
          const b = this.expectIdent('operation').value;
          pairs.push([a, b]);
          this.accept(';');
        }
        this.expect('}');
        svc.rules.push({ kind: 'ordering', pairs, loc: locOf(this.prev()) });
        continue;
      }
      if (this.accept('unique')) {
        const entity = this.expectIdent('record type').value;
        this.expect('.');
        const fields: string[] = [];
        if (this.accept('(')) {
          while (!this.is(')')) {
            fields.push(this.expectIdent('field').value);
            if (!this.accept(',')) break;
          }
          this.expect(')');
        } else {
          fields.push(this.expectIdent('field').value);
          while (this.accept(',')) {
            const other = this.expectIdent('record type').value;
            this.expect('.');
            fields.push(this.expectIdent('field').value);
            if (other !== entity) this.error('a unique tuple must stay on one record type');
          }
        }
        const path = entity + '.' + (fields.length === 1 ? fields[0] : '(' + fields.join(', ') + ')');
        svc.rules.push({ kind: 'unique', path, fields, loc: locOf(this.prev()) });
        continue;
      }
      if (this.accept('index')) {
        const entity = this.expectIdent('record type').value;
        const fields: string[] = [];
        if (this.accept('(')) {
          while (!this.is(')')) {
            fields.push(this.expectIdent('field').value);
            if (!this.accept(',')) break;
          }
          this.expect(')');
        } else {
          this.expect('.');
          fields.push(this.expectIdent('field').value);
        }
        const path = entity + '.' + (fields.length === 1 ? fields[0] : '(' + fields.join(', ') + ')');
        svc.rules.push({ kind: 'index', path, fields, loc: locOf(this.prev()) });
        continue;
      }
      // B100: `store Task -> archive` names the sql alias that holds one
      // entity. The arrow is the bind arrow: the entity is bound to a store,
      // not defaulted to whichever alias happens to be listed first.
      if (this.accept('store')) {
        const entity = this.expectIdent('record type').value;
        this.expect('->');
        const alias = this.expectIdent('sql alias').value;
        svc.rules.push({ kind: 'store', entity, alias, loc: locOf(this.prev()) });
        continue;
      }
      this.error('unknown rule ' + JSON.stringify(this.peek().value));
    }
    this.expect('}');
  }

  private parseEffects(): EffectsNode {
    const start = this.prev();
    this.expect('{');
    const allow: string[] = [];
    const deny: string[] = [];
    const clauseLocs: Record<string, Loc> = {};
    const nameLocs: { allow: Loc[]; deny: Loc[] } = { allow: [], deny: [] };
    let target: string[] = allow;
    let targetLocs: Loc[] = nameLocs.allow;
    while (!this.is('}')) {
      if (this.accept('allow')) {
        clauseLocs.allow = locOf(this.prev());
        target = allow;
        targetLocs = nameLocs.allow;
        continue;
      }
      if (this.accept('deny')) {
        clauseLocs.deny = locOf(this.prev());
        target = deny;
        targetLocs = nameLocs.deny;
        continue;
      }
      const nameStart = this.peek();
      // alias.* allows every effect of one capability: the check already
      // matches it, so the parser must not be the only place that refuses it.
      if (nameStart.kind === 'ident' && this.peek(1).value === '.' && this.peek(2).value === '*') {
        this.next();
        this.expect('.');
        this.expect('*');
        target.push(nameStart.value + '.*');
        targetLocs.push(locOf(nameStart));
        this.accept(',');
        continue;
      }
      target.push(this.parseQName());
      targetLocs.push(locOf(nameStart));
      this.accept(',');
    }
    this.expect('}');
    return { kind: 'effects', allow, deny, clauseLocs, nameLocs, loc: this.loc(start, this.prev()) };
  }

  private parseExamples(svc: ServiceNode): void {
    this.expect('{');
    while (!this.is('}')) {
      const start = this.expect('example');
      const name = this.expectIdent('example name').value;
      const example: ExampleNode = { kind: 'example', name, given: [], when: [], then: [], sectionCloses: {}, loc: locOf(this.prev()) };
      this.expect('{');
      while (!this.is('}')) {
        const section = this.expectIdent('example section').value;
        if (section !== 'given' && section !== 'when' && section !== 'then') {
          this.error('expected given, when or then, got ' + section);
        }
        const sectionOpen = this.expect('{');
        (example.sectionOpens ??= {})[section as 'given' | 'when' | 'then'] = locOf(sectionOpen);
        const stmts: Stmt[] = [];
        while (!this.is('}')) {
          if (this.accept('let')) {
            const stmtStart = this.prev();
            const varName = this.expectIdent('variable name').value;
            this.expect('=');
            stmts.push({ kind: 'let', name: varName, expr: this.parseExpr(), loc: locOf(stmtStart) });
          } else {
            const stmtStart = this.peek();
            stmts.push({ kind: 'expr', expr: this.parseExpr(), loc: locOf(stmtStart) });
          }
          this.accept(';');
        }
        this.expect('}');
        example.sectionCloses![section as 'given' | 'when' | 'then'] = locOf(this.prev());
        example[section as 'given' | 'when' | 'then'] = stmts;
      }
      const end = this.expect('}');
      example.loc = this.loc(start, end);
      svc.examples.push(example);
    }
    this.expect('}');
  }

  private parseBudget(): BudgetNode {
    const start = this.prev();
    this.expect('{');
    const items: Array<{ key: string; op: string | null; expr: Expr; loc: Loc }> = [];
    while (!this.is('}')) {
      const key = this.expectIdent('budget key').value;
      this.expect(':');
      let op: string | null = null;
      if (this.is('<=') || this.is('<') || this.is('>=') || this.is('>') || this.is('==')) {
        op = this.next().value;
      }
      const expr = this.parseExpr();
      items.push({ key, op, expr, loc: locOf(this.prev()) });
      this.accept(';');
    }
    this.expect('}');
    return { kind: 'budget', items, loc: this.loc(start, this.prev()) };
  }

  private parseUi(): UiNode {
    const start = this.expect('ui');
    const name = this.expectIdent('ui name').value;
    const ui: UiNode = {
      kind: 'ui', name, impl: 'spa', route: '/', title: null, uses: [],
      layout: null, assets: null, history: null, send: null, start: null,
      join: null, state: null, advance: null, locale: null, locales: null, theme: 'auto', render: 'static',
      slides: [], screens: [], clauseLocs: {}, loc: locOf(start),
    };
    this.expect('{');
    while (!this.is('}')) {
      if (this.is('slide')) {
        ui.slides.push(this.parseSlide());
        this.accept(';');
        continue;
      }
      if (this.is('screen')) {
        ui.screens.push(this.parseScreen());
        this.accept(';');
        continue;
      }
      const keyTok = this.expectIdent('ui property');
      const key = keyTok.value;
      ui.clauseLocs![key] = locOf(keyTok);
      if (key === 'uses') {
        while (true) {
          ui.uses.push(this.parseQName());
          if (!this.accept(',')) break;
        }
        this.accept(';');
        continue;
      }
      this.expect(':');
      if (key === 'kind' || key === 'impl') {
        ui.impl = this.expectIdent('ui kind').value;
      } else if (key === 'route') {
        ui.route = this.next().value;
      } else if (key === 'title') {
        ui.title = this.next().value;
      } else if (key === 'locale') {
        const value = this.next();
        if (value.kind !== 'string') this.error('locale requires a quoted tag like "en" or "ru-RU"');
        if (!/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(String(value.value))) {
          this.error('locale must be a BCP-47 tag: en, ru, pt-BR');
        }
        ui.locale = String(value.value);
      } else if (key === 'locales') {
        const value = this.next();
        if (value.kind !== 'string') this.error('locales requires a quoted list like "en, ru"');
        const tags = String(value.value).split(',').map((tag) => tag.trim()).filter(Boolean);
        if (tags.length === 0) this.error('locales needs at least one tag');
        for (const tag of tags) {
          if (!/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(tag)) this.error('locales must be BCP-47 tags: en, ru, pt-BR');
        }
        if (new Set(tags).size !== tags.length) this.error('locales repeats a tag');
        ui.locales = tags;
      } else if (key === 'layout') {
        const value = this.expectIdent('ui layout').value;
        if (value !== 'forms' && value !== 'chat' && value !== 'presentation') {
          this.error('layout must be forms, chat or presentation');
        }
        ui.layout = value;
      } else if (key === 'assets') {
        const value = this.next();
        if (value.kind !== 'string') this.error('assets requires a quoted directory like "web" or "frontend/dist"');
        ui.assets = String(value.value);
      } else if (key === 'render') {
        const value = this.expectIdent('ui render').value;
        if (value !== 'static' && value !== 'ssr') {
          this.error('render must be static or ssr');
        }
        ui.render = value;
      } else if (key === 'theme') {
        const value = this.expectIdent('ui theme').value;
        if (value !== 'auto' && value !== 'light' && value !== 'dark') {
          this.error('theme must be auto, light or dark');
        }
        ui.theme = value;
      } else if (key === 'history' || key === 'send' || key === 'start'
        || key === 'join' || key === 'state' || key === 'advance') {
        ui[key] = this.parseQName();
      } else {
        // A property the language does not know used to be parsed and thrown
        // away, so a typo printed clean and vanished on the next `fmt`.
        throw new ParseError(
          'unknown ui property ' + JSON.stringify(key) + '; expected kind, route, title, layout, assets, locale, locales, theme, render, start, join, state, advance, history, send, uses, slide or screen',
          locOf(keyTok),
        );
      }
      this.accept(';');
    }
    const end = this.expect('}');
    if (ui.locales && ui.locale && !ui.locales.includes(ui.locale)) {
      this.error('locale must be one of the declared locales');
    }
    ui.closeLoc = locOf(end);
    ui.loc = this.loc(start, end);
    return ui;
  }

  // slide "Title" {
  //   body: "Slide text"
  // }
  private parseSlide(): UiSlide {
    const start = this.expect('slide');
    const title = this.next();
    if (title.kind !== 'string') this.error('slide requires a quoted title');
    let body: string | null = null;
    let bodyLoc: Loc | undefined;
    this.expect('{');
    while (!this.is('}')) {
      const keyTok = this.expectIdent('slide property');
      const key = keyTok.value;
      this.expect(':');
      const value = this.next();
      if (key !== 'body') {
        throw new ParseError('unknown slide property ' + JSON.stringify(key) + '; a slide takes only body', locOf(keyTok));
      }
      if (value.kind !== 'string') this.error('slide body must be a quoted string');
      body = value.value;
      bodyLoc = locOf(value);
      this.accept(';');
    }
    const end = this.expect('}');
    return { title: title.value, body, bodyLoc, closeLoc: locOf(end), loc: this.loc(start, end) };
  }

  // screen home {
  //   title: "Home"
  //   data: Api.state
  //   every: 3000
  //   live: "room:{{query.id}}"
  //   Stack {
  //     Heading { text: "Hello" }
  //   }
  // }
  private parseScreen(): UiScreen {
    const start = this.expect('screen');
    const nameTok = this.expectIdent('screen name');
    const screen: UiScreen = {
      name: nameTok.value, title: null, data: null, every: null, live: null,
      blocks: [], clauseLocs: {}, loc: locOf(start),
    };
    this.expect('{');
    while (!this.is('}')) {
      if (this.peek().kind === 'eof') {
        this.error('unexpected end of file: missing closing `}` for screen ' + nameTok.value);
      }
      const token = this.peek();
      if (token.kind === 'ident' && this.peek(1).value === ':') {
        this.next();
        const key = token.value;
        this.expect(':');
        screen.clauseLocs[key] = locOf(token);
        if (key === 'title') {
          const value = this.next();
          if (value.kind !== 'string') this.error('screen title requires a quoted string');
          screen.title = String(value.value);
        } else if (key === 'data') {
          screen.data = this.parseQName();
        } else if (key === 'every') {
          const value = this.next();
          if (value.kind !== 'number') {
            this.error('screen every requires milliseconds as a number, for example 3000');
          }
          screen.every = Number(value.value);
        } else if (key === 'live') {
          const value = this.next();
          if (value.kind !== 'string') {
            this.error('screen live requires a quoted topic template, for example "room:{{query.id}}"');
          }
          screen.live = String(value.value);
        } else {
          throw new ParseError(
            'unknown screen property ' + JSON.stringify(key) + '; expected title, data, every, live or a component block',
            locOf(token),
          );
        }
        this.accept(';');
        this.accept(',');
        continue;
      }
      if (token.kind === 'ident' && this.peek(1).value === '{') {
        screen.blocks.push(this.parseComponent());
        this.accept(';');
        continue;
      }
      this.error('expected a screen property (title, data, every, live) or a component block, got ' + this.describe(token));
    }
    const end = this.expect('}');
    screen.closeLoc = locOf(end);
    screen.loc = this.loc(start, end);
    return screen;
  }

  // Heading { text: "Hello", level: 1 }
  // Card {
  //   title: "Room"
  //   Stack { ... }
  // }
  private parseComponent(): UiComponent {
    const start = this.expectIdent('component name');
    this.expect('{');
    const component: UiComponent = { name: start.value, props: {}, children: [], loc: locOf(start) };
    while (!this.is('}')) {
      if (this.peek().kind === 'eof') {
        this.error('unexpected end of file: missing closing `}` for component ' + component.name);
      }
      const token = this.peek();
      if (token.kind === 'ident' && this.peek(1).value === ':') {
        this.next();
        const key = token.value;
        this.expect(':');
        if (Object.hasOwn(component.props, key)) {
          throw new ParseError('component ' + component.name + ' repeats property ' + JSON.stringify(key), locOf(token));
        }
        component.props[key] = this.parseComponentValue(component.name, key);
        this.accept(';');
        this.accept(',');
        continue;
      }
      if (token.kind === 'ident' && this.peek(1).value === '{') {
        component.children.push(this.parseComponent());
        this.accept(';');
        continue;
      }
      this.error('expected a property or a nested component in ' + component.name + ', got ' + this.describe(token));
    }
    const end = this.expect('}');
    component.loc = this.loc(start, end);
    return component;
  }

  private parseComponentValue(component: string, key: string): UiProp {
    const token = this.next();
    if (token.kind === 'string') return { value: String(token.value), type: 'string', loc: locOf(token) };
    if (token.kind === 'number') return { value: Number(token.value), type: 'number', loc: locOf(token) };
    if (token.kind === 'punct' && token.value === '-' && this.peek().kind === 'number') {
      const number = this.next();
      return { value: -Number(number.value), type: 'number', loc: locOf(token) };
    }
    if (token.kind === 'ident') {
      if (token.value === 'true') return { value: true, type: 'ident', loc: locOf(token) };
      if (token.value === 'false') return { value: false, type: 'ident', loc: locOf(token) };
      let value = token.value;
      while (this.is('.') && this.peek(1).kind === 'ident') {
        this.next();
        value += '.' + this.next().value;
      }
      return { value, type: 'ident', loc: locOf(token) };
    }
    throw new ParseError(
      component + '.' + key + ' requires a quoted string, a number, true/false or a name',
      locOf(token),
    );
  }

  // saga Name {
  //   step reserve {
  //     call: reserve            // own op (unqualified)
  //     compensate: release
  //   }
  //   step charge {
  //     call: Billing.charge     // external service (qualified)
  //     compensate: Billing.refund
  //     retry: 3
  //   }
  // }
  private parseSaga(): SagaNode {
    const start = this.prev();
    const name = this.expectIdent('saga name').value;
    this.expect('{');
    const saga: SagaNode = { kind: 'saga', name, steps: [], loc: locOf(start) };
    while (!this.is('}')) {
      if (this.accept(';')) continue;
      this.expect('step');
      saga.steps.push(this.parseSagaStep());
    }
    const end = this.expect('}');
    // The location covers the whole block, not just the header: a diagnostic
    // and fmt's closing-brace anchor both need the real end.
    saga.loc = this.loc(start, end);
    return saga;
  }

  private parseSagaStep(): SagaStepNode {
    const start = this.prev();
    const name = this.expectIdent('step name').value;
    this.expect('{');
    const step: SagaStepNode = { name, call: null, compensate: null, retry: null, clauseLocs: {}, loc: locOf(start) };
    while (!this.is('}')) {
      if (this.accept(';')) continue;
      const keyTok = this.expectIdent('step clause');
      const key = keyTok.value;
      step.clauseLocs![key] = locOf(keyTok);
      this.expect(':');
      if (key === 'call') { step.call = this.parseQName(); continue; }
      if (key === 'compensate') { step.compensate = this.parseQName(); continue; }
      if (key === 'retry') { step.retry = this.parseIntLiteral('retry'); continue; }
      this.error('unexpected saga step clause ' + JSON.stringify(key));
    }
    step.closeLoc = locOf(this.expect('}'));
    return step;
  }

  // workflow Name {
  //   trigger cron("0 3 * * *", tz: "Europe/Moscow")
  //   overlap: skip
  //   step collect(day: Day) -> Snapshot {
  //     call: FileShare.scan
  //     needs: prepare
  //     onFail: skip
  //   }
  // }
  private parseWorkflow(): WorkflowNode {
    const start = this.expect('workflow');
    const name = this.expectIdent('workflow name').value;
    this.expect('{');
    const wf: WorkflowNode = {
      kind: 'workflow', name, trigger: null, overlap: null, catchup: null,
      retry: null, timeout: null, steps: [], clauseLocs: {}, loc: locOf(start),
    };
    while (!this.is('}')) {
      if (this.accept(';')) continue;
      if (this.is('step')) { wf.steps.push(this.parseWorkflowStep()); continue; }
      if (this.accept('trigger')) {
        const loc = locOf(this.prev());
        const trigger = this.parseTrigger();
        if (wf.trigger) {
          (wf.duplicates ??= []).push({ key: 'trigger', loc });
          continue;
        }
        wf.clauseLocs!.trigger = loc;
        wf.trigger = trigger;
        continue;
      }
      const keyTok = this.expectIdent('workflow clause');
      const key = keyTok.value;
      // First clause wins; a copy is recorded for A067 instead of silently
      // replacing the value the rest of the pipeline already read.
      const dup = wf.clauseLocs![key] !== undefined;
      if (dup) (wf.duplicates ??= []).push({ key, loc: locOf(keyTok) });
      else wf.clauseLocs![key] = locOf(keyTok);
      this.expect(':');
      if (key === 'overlap') {
        const value = this.expectIdent('overlap policy').value;
        if (value !== 'skip' && value !== 'queue' && value !== 'parallel') {
          this.error('overlap must be skip, queue or parallel');
        }
        if (!dup) wf.overlap = value;
        continue;
      }
      if (key === 'catchup') {
        const value = this.expectIdent('catchup policy').value;
        if (value !== 'none' && value !== 'last' && value !== 'all') {
          this.error('catchup must be none, last or all');
        }
        if (!dup) wf.catchup = value;
        continue;
      }
      if (key === 'retry') { const value = this.parseIntLiteral('retry'); if (!dup) wf.retry = value; continue; }
      if (key === 'timeout') { const value = this.parseExpr(); if (!dup) wf.timeout = value; continue; }
      this.error('unexpected workflow clause ' + JSON.stringify(key));
    }
    const end = this.expect('}');
    wf.closeLoc = locOf(end);
    wf.loc = this.loc(start, end);
    return wf;
  }

  private parseWorkflowStep(): WorkflowStepNode {
    const start = this.expect('step');
    const name = this.expectIdent('step name').value;
    const params = this.parseParams();
    let returns: TypeExpr | null = null;
    if (this.accept('->')) returns = this.parseTypeExpr();
    this.expect('{');
    const step: WorkflowStepNode = {
      name, params, returns, call: null, needs: [], effects: [], onFail: null,
      retry: null, timeout: null, clauseLocs: {}, loc: locOf(start),
    };
    while (!this.is('}')) {
      if (this.accept(';')) continue;
      const keyTok = this.expectIdent('step clause');
      const key = keyTok.value;
      const canonical = canonicalStepClause(key);
      const dup = step.clauseLocs![canonical] !== undefined;
      if (dup) (step.duplicates ??= []).push({ key: canonical, loc: locOf(keyTok) });
      else step.clauseLocs![canonical] = locOf(keyTok);
      this.expect(':');
      if (key === 'call') { const value = this.parseQName(); if (!dup) step.call = value; continue; }
      if (key === 'needs') {
        const names: string[] = [];
        while (true) {
          names.push(this.expectIdent('step name').value);
          if (!this.accept(',')) break;
        }
        if (!dup) step.needs = names;
        continue;
      }
      if (key === 'effects') {
        const effects: string[] = [];
        while (true) {
          const alias = this.expectIdent('effect alias').value;
          this.expect('.');
          const effect = this.expectIdent('effect name').value;
          effects.push(alias + '.' + effect);
          if (!this.accept(',')) break;
        }
        if (!dup) step.effects = effects;
        continue;
      }
      if (key === 'onFail' || key === 'onfail' || key === 'on_fail') {
        const value = this.expectIdent('failure policy').value;
        if (value !== 'stop' && value !== 'skip' && value !== 'retry' && value !== 'continue') {
          this.error('onFail must be stop, skip, retry or continue');
        }
        if (!dup) step.onFail = value;
        continue;
      }
      if (key === 'retry') { const value = this.parseIntLiteral('retry'); if (!dup) step.retry = value; continue; }
      if (key === 'timeout') { const value = this.parseExpr(); if (!dup) step.timeout = value; continue; }
      this.error('unexpected step clause ' + JSON.stringify(key));
    }
    const end = this.expect('}');
    step.closeLoc = locOf(end);
    step.loc = this.loc(start, end);
    return step;
  }

  // cron("0 3 * * *", tz: "..."), event(Something), manual, after Cleanup,
  // after 30s, at(2026-11-18T12:00:05Z)
  private parseTrigger(): TriggerNode {
    const start = this.peek();
    // `after` takes its argument outside the parentheses: `after Cleanup`
    // (wait for a job) or `after 30s` (a delay). parseExpr alone would stop
    // at the bare word and hand `Cleanup`/`30s` to the workflow loop, which
    // rejected a documented trigger with "unexpected workflow clause".
    if (start.kind === 'ident' && start.value === 'after' && this.peek(1).kind !== 'punct') {
      this.next();
      const value = this.parseExpr();
      return { kind: 'after', args: [{ value, loc: locOf(start) }], loc: this.loc(start, this.prev()) };
    }
    const expr = this.parseExpr();
    if (expr.kind === 'call' && expr.callee.kind === 'ident') {
      return { kind: expr.callee.name, args: expr.args, loc: expr.loc };
    }
    if (expr.kind === 'ident') return { kind: expr.name, args: [], loc: expr.loc };
    this.error('trigger must be cron(...), event(...), manual, after <job|duration> or at(<instant>)');
  }

  private parseIntLiteral(what: string): number {
    const tok = this.peek();
    if (tok.kind !== 'number') this.error(what + ' must be a number');
    this.next();
    return Number(tok.value);
  }

  private parseEnvironment(): EnvironmentNode {
    const start = this.expect('environment');
    const name = this.expectIdent('environment name').value;
    this.expect('{');
    const binds: BindNode[] = [];
    let deploy: DeployNode | null = null;
    while (!this.is('}')) {
      if (this.accept('bind')) {
        const bindStart = this.prev();
        const alias = this.expectIdent('alias').value;
        this.expect('->');
        const provider = this.parseQName();
        const args: Record<string, Expr> = {};
        if (this.accept('(')) {
          while (!this.is(')')) {
            const key = this.expectIdent('binding argument').value;
            this.expect(':');
            args[key] = this.parseExpr();
            this.accept(',');
          }
          this.expect(')');
        }
        const guarantees: string[] = [];
        if (this.accept('guarantees')) {
          this.expect('[');
          while (!this.is(']')) { guarantees.push(this.expectIdent('guarantee').value); this.accept(','); }
          this.expect(']');
        }
        binds.push({ kind: 'bind', alias, provider, args, guarantees, loc: this.loc(bindStart, this.prev()) });
        continue;
      }
      if (this.accept('deploy')) {
        const deployStart = this.prev();
        const provider = this.expectIdent('deploy provider').value;
        const args: Record<string, Expr> = {};
        if (this.accept('(')) {
          while (!this.is(')')) {
            const key = this.expectIdent('deploy argument').value;
            this.expect(':');
            args[key] = this.parseExpr();
            this.accept(',');
          }
          this.expect(')');
        }
        deploy = { kind: 'deploy', provider, args, loc: this.loc(deployStart, this.prev()) };
        continue;
      }
      this.error('unexpected environment member ' + JSON.stringify(this.peek().value));
    }
    const end = this.expect('}');
    return { kind: 'environment', name, binds, deploy, loc: this.loc(start, end) };
  }

  // ---------- expressions ----------

  parseExpr(): Expr { return this.parseOr(); }

  private parseOr(): Expr {
    let left = this.parseAnd();
    while (this.is('||')) {
      const op = this.next().value;
      left = this.binary(op, left, this.parseAnd());
    }
    return left;
  }

  private parseAnd(): Expr {
    let left = this.parseEquality();
    while (this.is('&&')) {
      const op = this.next().value;
      left = this.binary(op, left, this.parseEquality());
    }
    return left;
  }

  private parseEquality(): Expr {
    let left = this.parseCompare();
    while (this.is('==') || this.is('!=') || this.is('is')) {
      const op = this.next().value;
      if (op === 'is') {
        const errName = this.expectIdent('error name').value;
        left = { kind: 'is', expr: left, error: errName, loc: this.locOfList(left) };
        continue;
      }
      left = this.binary(op, left, this.parseCompare());
    }
    return left;
  }

  private parseCompare(): Expr {
    let left = this.parseAdd();
    while (this.is('<') || this.is('>') || this.is('<=') || this.is('>=') || this.is('in')) {
      const op = this.next().value;
      left = this.binary(op, left, this.parseAdd());
    }
    return left;
  }

  private parseAdd(): Expr {
    let left = this.parseMul();
    while (this.is('+') || this.is('-')) {
      const op = this.next().value;
      left = this.binary(op, left, this.parseMul());
    }
    return left;
  }

  private parseMul(): Expr {
    let left = this.parseUnary();
    while (this.is('*') || this.is('/') || this.is('%')) {
      const op = this.next().value;
      left = this.binary(op, left, this.parseUnary());
    }
    return left;
  }

  private parseUnary(): Expr {
    if (this.is('!') || this.is('-')) {
      const start = this.peek();
      const op = this.next().value;
      return { kind: 'unary', op, operand: this.parseUnary(), loc: this.locOfList(start) };
    }
    return this.parsePostfix();
  }

  private parsePostfix(): Expr {
    let expr = this.parseAtom();
    while (true) {
      if (this.accept('.')) {
        const prop = this.expectIdent('property').value;
        expr = { kind: 'member', object: expr, property: prop, loc: this.locOfList(expr) };
        continue;
      }
      if (this.is('(')) {
        const args = this.parseArgs();
        expr = { kind: 'call', callee: expr, args, loc: this.locOfList(expr) };
        continue;
      }
      if (this.accept('[')) {
        const index = this.parseExpr();
        this.expect(']');
        expr = { kind: 'call', callee: { kind: 'member', object: expr, property: '[]', loc: this.locOfList(expr) }, args: [{ value: index, loc: this.locOfList(index) }], loc: this.locOfList(expr) };
        continue;
      }
      break;
    }
    return expr;
  }

  private parseArgs(): Arg[] {
    const args: Arg[] = [];
    this.expect('(');
    while (!this.is(')')) {
      const start = this.peek();
      if (this.peek().kind === 'ident' && this.peek(1).value === ':') {
        const name = this.next().value;
        this.expect(':');
        args.push({ name, value: this.parseExpr(), loc: locOf(start) });
      } else {
        args.push({ value: this.parseExpr(), loc: locOf(start) });
      }
      this.accept(',');
    }
    this.expect(')');
    return args;
  }

  private parseAtom(): Expr {
    const tok = this.peek();
    if (tok.kind === 'string') {
      this.next();
      return { kind: 'literal', value: tok.value, raw: tok.raw, loc: locOf(tok) };
    }
    if (tok.kind === 'datetime') {
      // Kept as a string with its original text: the emitter writes the
      // instant into the manifest, fmt prints it back without quotes.
      this.next();
      return { kind: 'literal', value: tok.value, raw: tok.raw, loc: locOf(tok) };
    }
    if (tok.kind === 'number') {
      this.next();
      const m = /^([0-9.]+)([a-zA-Z]+)?$/.exec(tok.value);
      if (m && m[2]) {
        return { kind: 'duration', value: Number(m[1]), unit: m[2], loc: locOf(tok) };
      }
      return { kind: 'literal', value: Number(tok.value), raw: tok.raw, loc: locOf(tok) };
    }
    if (tok.kind === 'ident') {
      if (tok.value === 'true' || tok.value === 'false') {
        this.next();
        return { kind: 'literal', value: tok.value === 'true', raw: tok.value, loc: locOf(tok) };
      }
      if (tok.value === 'null') {
        this.next();
        return { kind: 'literal', value: null, raw: 'null', loc: locOf(tok) };
      }
      this.next();
      return { kind: 'ident', name: tok.value, loc: locOf(tok) };
    }
    if (this.is('{')) {
      // A record literal: { member: "ann", age: 3 }. It is the direct form of a
      // record-typed parameter, so an example does not need a fake operation
      // to produce one.
      const recordLoc = locOf(tok);
      this.next();
      const fields: Array<{ name: string; value: Expr; loc: Loc }> = [];
      while (!this.is('}')) {
        const fieldName = this.expectIdent('field').value;
        this.expect(':');
        fields.push({ name: fieldName, value: this.parseExpr(), loc: locOf(this.prev()) });
        if (!this.accept(',')) break;
      }
      this.expect('}');
      return { kind: 'record', fields, loc: recordLoc };
    }
    if (this.is('[')) {
      // A list literal: ["ann", "bob"]. It is the one value shape a list<T>
      // parameter can carry in an example, so the parser has to know it.
      const loc = locOf(tok);
      this.next();
      const items: Expr[] = [];
      while (!this.is(']')) {
        items.push(this.parseExpr());
        if (!this.accept(',')) break;
      }
      this.expect(']');
      return { kind: 'list', items, loc };
    }
    if (this.accept('(')) {
      const expr = this.parseExpr();
      this.expect(')');
      return expr;
    }
    this.error('unexpected token in expression ' + this.describe(tok));
  }

  private binary(op: string, left: Expr, right: Expr): Expr {
    return { kind: 'binary', op, left, right, loc: this.loc2(left.loc, right.loc) };
  }

  // ---------- helpers ----------

  private parseQName(): string {
    let name = this.expectIdent('name').value;
    while (this.is('.') && this.peek(1).kind === 'ident') {
      this.next();
      name += '.' + this.next().value;
    }
    return name;
  }


  private peek(offset = 0): Token { return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)]; }
  private next(): Token { return this.tokens[Math.min(this.pos++, this.tokens.length - 1)]; }
  private prev(): Token { return this.tokens[Math.max(0, this.pos - 1)]; }
  private is(value: string): boolean { const t = this.peek(); return t.kind !== 'eof' && t.value === value; }
  private accept(value: string): boolean { if (!this.is(value)) return false; this.pos++; return true; }

  // A token echoed back in an error is `""` at end of file, which reads like a
  // typo in the message rather than a truncated spec. Name it once here.
  private describe(tok: Token): string {
    return tok.kind === 'eof' ? 'end of file' : JSON.stringify(tok.value);
  }

  private expect(value: string): Token {
    if (!this.is(value)) this.error('expected ' + JSON.stringify(value) + ', got ' + this.describe(this.peek()));
    return this.next();
  }

  private expectIdent(what: string): Token {
    const tok = this.peek();
    if (tok.kind !== 'ident') this.error('expected ' + what + ', got ' + this.describe(tok));
    this.pos++;
    return tok;
  }

  private error(message: string): never {
    throw new ParseError(message, locOf(this.peek()));
  }

  private loc(start: Token, end: Token): Loc {
    const a = locOf(start);
    const b = locOf(end);
    return { ...a, endLine: b.endLine, endCol: b.endCol, end: b.end };
  }

  private loc2(a: Loc, b: Loc): Loc {
    return { ...a, endLine: b.endLine, endCol: b.endCol, end: b.end };
  }

  private locOfList(expr: Expr | Token): Loc {
    return 'loc' in expr ? expr.loc : locOf(expr);
  }
}
