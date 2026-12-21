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

export interface ArcodLockModule {
  version: string;
  // Where the operator got the module: path:./vendor/orders, git:https://...
  source: string;
  files: ArcodLockFile[];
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
    const entry = value as { version?: unknown; source?: unknown; files?: unknown };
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
    modules[name] = { version: entry.version, source: entry.source, files: files.sort(byPath) };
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
    modules[name] = {
      version: entry.version,
      source: entry.source,
      files: entry.files.slice().sort(byPath).map((file) => ({ path: file.path, sha256: file.sha256 })),
    };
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
