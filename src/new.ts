// arcod new: scaffold a minimal, valid service so a new project starts from a
// spec that parses and checks clean, not from an empty directory.

import { mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from './parser.ts';
import { check } from './check.ts';

export function isValidName(name: string): boolean {
  return /^[a-z][a-z0-9_-]*$/.test(name);
}

export function serviceName(name: string): string {
  const camel = name.split(/[-_]+/).filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join('');
  return camel || 'Service';
}

// Arcod identifiers are [A-Za-z_][A-Za-z0-9_]* — hyphens are not allowed, so a
// slug like todo-list becomes the module name todo_list.
export function moduleName(name: string): string {
  return name.replace(/-/g, '_');
}

export function specSource(name: string, since: string): string {
  const svc = serviceName(name);
  const mod = moduleName(name);
  return `module ${mod} @0.1.0 {
  meta {
    owner: "@you"
    status: "draft"
    since: "${since}"
  }
}

error NotFound

service ${svc} : http {
  contract {
    public op ping() -> string {
      route: "GET /v1/ping"
      post: result == "pong"
    }

    public op echo(text: string) -> string {
      route: "POST /v1/echo"
      errors: NotFound
      on error NotFound: text != null
      post: result == text
    }
  }

  examples {

    example ping_ok {
      when {
        let r = ping()
      }
      then {
        r == "pong"
      }
    }

    example echo_roundtrip {
      when {
        let r = echo("hi")
      }
      then {
        r == "hi"
      }
    }
  }
}

environment dev {
  deploy docker
}
`;
}

const GITIGNORE = `node_modules/
.arcod/
dist/
*.log
.DS_Store
`;

const IMPL_README = [
  '# Operation bodies',
  '',
  'Write one file per operation here, e.g. ping.mjs:',
  '',
  '    export async function ping(input, io) {',
  '      return "pong";',
  '    }',
  '',
  'Run "arcod build --impl" to generate bodies with a local model, or hand-write',
  'them. A body sees the io adapter; its imports must be relative modules inside',
  'impl/ (no packages, no raw network/fs/exec).',
  '',
  'A module with several services files each body under impl/<Service>/<op>.mjs.',
  '',
  'With a kv store the adapter carries io.get(key) and io.set(key, value): the',
  'value goes in and comes back whole, and a missing key is null. The record',
  'shape is the runtime business — the key is "msg:<key>" and the stored JSON',
  'is { b: <value>, h: <hash|null> } — but io.load/io.save expose that envelope',
  'if you need it (save expects { b }, so save(k, {value: 7}) stores b: null).',
  'A counter is not a record: io.counter(key, by) is one INCRBY at the raw',
  'key — the same key a Go body moves with io.KV.Incr — so a number two',
  'languages share does not need the envelope.',
  '',
  'Also: io.del, io.has, io.seen, io.takeIf, io.scan, io.new (uuid), and',
  'io.queuePublish when the service binds a queue.',
  '',
].join('\n');

export interface ScaffoldResult {
  dir: string;
  files: string[];
}

export interface ScaffoldOptions {
  // Overwrite an existing project. Without it `arcod new` refuses to clobber
  // main.arc: a second run in the same directory is almost always a mistake.
  force?: boolean;
}

export async function scaffold(name: string, target: string, options: ScaffoldOptions = {}): Promise<ScaffoldResult> {
  const dir = join(target, name);
  const files: string[] = [];

  // A file where the project directory should go is a different mistake than
  // a non-empty directory: mkdir would answer with a raw ENOTDIR from deep
  // inside the scaffold. Name it here, where the user can act on it.
  const info = await stat(dir).catch(() => null);
  if (info && !info.isDirectory()) {
    throw new Error(dir + ' already exists and is not a directory (pick another name or remove it)');
  }

  const existing = await readdir(dir).catch(() => null);
  if (existing && existing.length > 0 && !options.force) {
    throw new Error(dir + ' already exists and is not empty (pass --force to overwrite main.arc)');
  }

  await mkdir(join(dir, 'impl'), { recursive: true });

  const spec = specSource(name, new Date().toISOString().slice(0, 10));

  // The scaffold must itself be a valid spec: catch template drift here, not at
  // the user's first check.
  const diags = check(parse(spec, 'main.arc'));
  const errors = diags.filter((d) => d.severity === 'error');
  if (errors.length > 0) {
    throw new Error('scaffold template is broken: ' + errors.map((d) => d.code + ' ' + d.message).join('; '));
  }

  await writeFile(join(dir, 'main.arc'), spec, 'utf8');
  files.push('main.arc');
  await writeFile(join(dir, '.gitignore'), GITIGNORE, 'utf8');
  files.push('.gitignore');
  await writeFile(join(dir, 'impl', 'README.md'), IMPL_README, 'utf8');
  files.push('impl/README.md');

  return { dir, files };
}
