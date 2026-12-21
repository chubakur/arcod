// Dependency lock for vendored modules (B396, slice 2).
//
// `use module <name> @<version>` may only be resolved from a module copied
// into `arc_modules/<name>/<version>/` and recorded in `arcod.lock`; the
// compiler never reaches the network. A lock entry pins the source and the
// sha256 of every file, so check and build can prove the tree on disk is
// exactly what the operator vendored. Parsing and validation stay pure;
// filesystem helpers are used by `arcod deps` and by check later.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const ARCOD_LOCK_FILE = 'arcod.lock';
export const ARCOD_MODULES_DIR = 'arc_modules';
export const ARCOD_LOCK_VERSION = 1;

export interface ArcodLockFile {
  // POSIX path relative to the module directory (no absolute paths, no ..).
  path: string;
  // 64 lowercase hex digits.
  sha256: string;
}

export interface ArcodLockRequirement {
  name: string;
  // Exact version this module was built against.
  version: string;
}

export interface ArcodLockModule {
  version: string;
  // Where the operator got the module: path:./vendor/orders, git:https://...
  source: string;
  files: ArcodLockFile[];
  // Other locked modules this one needs; checked by validateLockGraph.
  requires?: ArcodLockRequirement[];
}

export interface ArcodLock {
  version: typeof ARCOD_LOCK_VERSION;
  modules: Record<string, ArcodLockModule>;
}

const NAME_RE = /^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)*$/;
const VERSION_RE = /^\d+(\.\d+){0,2}(-[0-9A-Za-z.-]+)?$/;
const SHA_RE = /^[0-9a-f]{64}$/;

function byPath(a: ArcodLockFile, b: ArcodLockFile): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

export function validModuleName(name: string): boolean {
  return NAME_RE.test(name);
}

export function validModuleVersion(version: string): boolean {
  return VERSION_RE.test(version);
}

function validFilePath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length === 0) return false;
  if (path.includes('\0') || path.includes('\\')) return false;
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) return false;
  const parts = path.split('/');
  return parts.every((part) => part.length > 0 && part !== '.' && part !== '..');
}

// Every error is a sentence a CLI can print as-is; a single bad entry makes
// the whole lock unusable, so lock is null whenever errors is not empty.
export function parseArcodLock(text: string): { lock: ArcodLock | null; errors: string[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { lock: null, errors: ['arcod.lock is not valid JSON: ' + (error instanceof Error ? error.message : String(error))] };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { lock: null, errors: ['arcod.lock must be a JSON object'] };
  }
  const raw = parsed as { version?: unknown; modules?: unknown };
  const errors: string[] = [];
  if (raw.version !== ARCOD_LOCK_VERSION) {
    errors.push('arcod.lock version must be ' + ARCOD_LOCK_VERSION + ', got ' + JSON.stringify(raw.version));
  }
  if (!raw.modules || typeof raw.modules !== 'object' || Array.isArray(raw.modules)) {
    errors.push('arcod.lock needs a modules object');
    return { lock: null, errors };
  }
  const modules: Record<string, ArcodLockModule> = {};
  for (const [name, value] of Object.entries(raw.modules as Record<string, unknown>)) {
    if (!NAME_RE.test(name)) {
      errors.push('module name ' + JSON.stringify(name) + ' is not a dotted lower-case name');
      continue;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      errors.push('module ' + name + ' must be an object');
      continue;
    }
    const entry = value as { version?: unknown; source?: unknown; files?: unknown; requires?: unknown };
    if (typeof entry.version !== 'string' || !VERSION_RE.test(entry.version)) {
      errors.push('module ' + name + ' needs a numeric version, got ' + JSON.stringify(entry.version));
      continue;
    }
    if (typeof entry.source !== 'string' || entry.source.trim().length === 0) {
      errors.push('module ' + name + ' needs a non-empty source');
      continue;
    }
    if (!Array.isArray(entry.files) || entry.files.length === 0) {
      errors.push('module ' + name + ' needs a non-empty files list');
      continue;
    }
    const files: ArcodLockFile[] = [];
    const seen = new Set<string>();
    for (const item of entry.files) {
      const file = (item && typeof item === 'object' && !Array.isArray(item)) ? item as { path?: unknown; sha256?: unknown } : null;
      if (!file || !validFilePath(file.path)) {
        errors.push('module ' + name + ' has an unsafe or missing file path ' + JSON.stringify(file ? file.path : item));
        continue;
      }
      if (typeof file.sha256 !== 'string' || !SHA_RE.test(file.sha256)) {
        errors.push('module ' + name + ' file ' + file.path + ' needs a 64-digit lowercase sha256');
        continue;
      }
      if (seen.has(file.path)) {
        errors.push('module ' + name + ' lists ' + file.path + ' twice');
        continue;
      }
      seen.add(file.path);
      files.push({ path: file.path, sha256: file.sha256 });
    }
    if (files.length !== entry.files.length) continue;
    let requires: ArcodLockRequirement[] | undefined;
    if (entry.requires !== undefined) {
      if (!Array.isArray(entry.requires)) {
        errors.push('module ' + name + ' requires must be a list');
        continue;
      }
      requires = [];
      const wanted = new Set<string>();
      for (const item of entry.requires) {
        const req = (item && typeof item === 'object' && !Array.isArray(item)) ? item as { name?: unknown; version?: unknown } : null;
        if (!req || typeof req.name !== 'string' || !NAME_RE.test(req.name)) {
          errors.push('module ' + name + ' has an invalid requirement name ' + JSON.stringify(req ? req.name : item));
          continue;
        }
        if (typeof req.version !== 'string' || !VERSION_RE.test(req.version)) {
          errors.push('module ' + name + ' requirement ' + req.name + ' needs a numeric version, got ' + JSON.stringify(req.version));
          continue;
        }
        if (wanted.has(req.name)) {
          errors.push('module ' + name + ' requires ' + req.name + ' twice');
          continue;
        }
        wanted.add(req.name);
        requires.push({ name: req.name, version: req.version });
      }
      if (requires.length !== entry.requires.length) continue;
    }
    const locked: ArcodLockModule = { version: entry.version, source: entry.source, files: files.sort(byPath) };
    if (requires && requires.length > 0) locked.requires = requires.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    modules[name] = locked;
  }
  if (errors.length > 0) return { lock: null, errors };
  return { lock: { version: ARCOD_LOCK_VERSION, modules }, errors: [] };
}

// Stable output: modules and files sorted, two-space indent, newline at EOF.
// Two runs over the same vendored tree produce byte-identical lockfiles.
export function serializeArcodLock(lock: ArcodLock): string {
  const modules: Record<string, ArcodLockModule> = {};
  for (const name of Object.keys(lock.modules).sort()) {
    const entry = lock.modules[name];
    const out: ArcodLockModule = {
      version: entry.version,
      source: entry.source,
      files: entry.files.slice().sort(byPath).map((file) => ({ path: file.path, sha256: file.sha256 })),
    };
    if (entry.requires && entry.requires.length > 0) {
      out.requires = entry.requires.slice().sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map((req) => ({ name: req.name, version: req.version }));
    }
    modules[name] = out;
  }
  return JSON.stringify({ version: lock.version, modules }, null, 2) + '\n';
}

// The exact version written in `use module` must match the lock entry;
// without a version clause the locked one is enough (the clause is pinned by
// the lockfile itself).
export function lockedModule(lock: ArcodLock, name: string, version?: string): ArcodLockModule | null {
  const entry = lock.modules[name];
  if (!entry) return null;
  if (version !== undefined && entry.version !== version) return null;
  return entry;
}

// Requirements must name a locked module at the exact version, and the
// graph must be acyclic: a lock that cannot be resolved never reaches check.
// With `from`, only problems reachable from that locked module are returned:
// a cycle among transitive requirements belongs to every module that pulls
// it in, not just to the names that happen to appear in the cycle text.
export function validateLockGraph(lock: ArcodLock, from?: string): string[] {
  const problems: Array<{ message: string; modules: string[] }> = [];
  const names = Object.keys(lock.modules).sort();
  for (const name of names) {
    const entry = lock.modules[name];
    for (const req of entry.requires ?? []) {
      const target = lock.modules[req.name];
      if (!target) {
        problems.push({ message: name + ' requires ' + req.name + ' @' + req.version + ', which is not in arcod.lock', modules: [name, req.name] });
      } else if (target.version !== req.version) {
        problems.push({ message: name + ' requires ' + req.name + ' @' + req.version + ', but it is locked at ' + target.version, modules: [name, req.name] });
      }
    }
  }
  const state = new Map<string, 'visiting' | 'done'>();
  const stack: string[] = [];
  const visit = (name: string): void => {
    const seen = state.get(name);
    if (seen === 'done') return;
    if (seen === 'visiting') {
      const at = stack.indexOf(name);
      const cycle = stack.slice(at).concat(name);
      problems.push({ message: 'dependency cycle: ' + cycle.join(' -> '), modules: cycle });
      return;
    }
    state.set(name, 'visiting');
    stack.push(name);
    for (const req of lock.modules[name].requires ?? []) {
      if (lock.modules[req.name]) visit(req.name);
    }
    stack.pop();
    state.set(name, 'done');
  };
  for (const name of names) visit(name);
  if (from === undefined) return problems.map((problem) => problem.message);
  const reachable = new Set<string>();
  const walk = (name: string): void => {
    if (reachable.has(name)) return;
    const entry = lock.modules[name];
    if (!entry) return;
    reachable.add(name);
    for (const req of entry.requires ?? []) walk(req.name);
  };
  walk(from);
  return problems.filter((problem) => problem.modules.some((name) => reachable.has(name))).map((problem) => problem.message);
}

export function moduleDirectory(root: string, name: string, version: string): string {
  return join(root, ARCOD_MODULES_DIR, name, version);
}

// Recursively hash every regular file of a module directory. Paths are
// POSIX-style so a lockfile written on Windows matches one written on Linux.
export function moduleFileDigests(dir: string): ArcodLockFile[] {
  const out: ArcodLockFile[] = [];
  const walk = (rel: string): void => {
    const abs = rel ? join(dir, rel) : dir;
    const entries = readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const child = rel ? rel + '/' + entry.name : entry.name;
      if (entry.isDirectory()) {
        walk(child);
        continue;
      }
      if (!entry.isFile()) throw new Error('module file ' + child + ' is not a regular file');
      out.push({ path: child, sha256: sha256Hex(readFileSync(join(dir, child))) });
    }
  };
  walk('');
  return out.sort(byPath);
}

export function buildLockModule(name: string, version: string, source: string, dir: string): ArcodLockModule {
  if (!NAME_RE.test(name)) throw new Error('module name ' + JSON.stringify(name) + ' is not a dotted lower-case name');
  if (!VERSION_RE.test(version)) throw new Error('module version ' + JSON.stringify(version) + ' is not numeric');
  if (source.trim().length === 0) throw new Error('module source must not be empty');
  const files = moduleFileDigests(dir);
  if (files.length === 0) throw new Error('module directory ' + dir + ' has no files');
  return { version, source, files };
}

// Compare the tree on disk with the lock entry: missing, changed and extra
// files are all reported, so a stale or tampered vendored module never builds.
export function verifyLockedModule(module: ArcodLockModule, dir: string): string[] {
  let actual: ArcodLockFile[];
  try {
    actual = moduleFileDigests(dir);
  } catch (error) {
    return ['cannot read module directory ' + dir + ': ' + (error instanceof Error ? error.message : String(error))];
  }
  const problems: string[] = [];
  const expected = new Map(module.files.map((file) => [file.path, file.sha256]));
  const found = new Map(actual.map((file) => [file.path, file.sha256]));
  for (const [path, hash] of expected) {
    if (!found.has(path)) problems.push('missing file ' + path);
    else if (found.get(path) !== hash) problems.push('sha256 mismatch for ' + path);
  }
  for (const path of found.keys()) {
    if (!expected.has(path)) problems.push('unexpected file ' + path);
  }
  return problems.sort();
}
