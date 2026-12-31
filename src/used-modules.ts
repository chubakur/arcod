// Resolution of `use module <name> @<version>` against the vendored tree
// (B396, slice 4). The compiler never reaches the network: a module is only
// visible when arcod.lock pins it and arc_modules/<name>/<version>/ matches
// the recorded sha256 of every file. Problems are returned as structured
// values; check() turns them into A152-A155 at the `use module` line.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ModuleNode, UseNode } from './ast.ts';
import { loadModule, ModuleLoadError } from './modules.ts';
import { ParseError, parse } from './parser.ts';
import {
  ARCOD_LOCK_FILE,
  lockedModule,
  moduleDirectory,
  parseArcodLock,
  validateLockGraph,
  verifyLockedModule,
} from './lockfile.ts';

export type UsedModuleCode = 'A152' | 'A153' | 'A154' | 'A155';

export interface UsedModuleProblem {
  name: string;
  // Version as written at the use site, so two uses of one name report their
  // own problem; undefined means the lock picked the version.
  version?: string;
  code: UsedModuleCode;
  message: string;
  hint: string;
}

export interface ResolvedUsedModule {
  name: string;
  version: string;
  module: ModuleNode;
}

export interface UsedModules {
  modules: ResolvedUsedModule[];
  problems: UsedModuleProblem[];
}

export function useModuleKey(name: string, version?: string): string {
  return name + '@' + (version ?? '*');
}

export function moduleProblemsFor(used: UsedModules, use: UseNode): UsedModuleProblem[] {
  return used.problems.filter((problem) => problem.name === use.name && problem.version === use.version);
}

export function resolvedModulesFor(used: UsedModules, use: UseNode): ResolvedUsedModule[] {
  return used.modules.filter((item) => item.name === use.name && (use.version === undefined || item.version === use.version));
}

export function resolveUsedModules(root: string, uses: UseNode[]): UsedModules {
  const moduleUses = uses.filter((use) => use.what === 'module');
  if (moduleUses.length === 0) return { modules: [], problems: [] };

  const problems: UsedModuleProblem[] = [];
  const add = (use: UseNode, code: UsedModuleCode, message: string, hint: string): void => {
    problems.push({ name: use.name, version: use.version, code, message, hint });
  };
  const depHint = 'vendor it with `arcod deps add <name>@<version> --from <dir>`; see docs/rfc-dependencies.md';

  let lockText: string;
  try {
    lockText = readFileSync(join(root, ARCOD_LOCK_FILE), 'utf8');
  } catch (error) {
    // fs.readFileSync always throws a Node SystemError here
    const reason = (error as Error).message;
    for (const use of moduleUses) {
      add(use, 'A152', 'use module ' + use.name + ' is not locked: cannot read arcod.lock (' + reason + ')', depHint);
    }
    return { modules: [], problems };
  }
  const parsedLock = parseArcodLock(lockText);
  if (!parsedLock.lock) {
    const reason = parsedLock.errors.join('; ');
    for (const use of moduleUses) {
      add(use, 'A152', 'use module ' + use.name + ' cannot be resolved: arcod.lock is invalid: ' + reason, depHint);
    }
    return { modules: [], problems };
  }
  const lock = parsedLock.lock;

  for (const use of moduleUses) {
    for (const problem of validateLockGraph(lock, use.name)) {
      add(use, 'A154', 'use module ' + use.name + ': ' + problem, 'fix requires in arcod.lock, or re-vendor with `arcod deps add`');
    }
  }

  const modules: ResolvedUsedModule[] = [];
  const loaded = new Map<string, { module: ModuleNode }>();
  for (const use of moduleUses) {
    const entry = lockedModule(lock, use.name, use.version);
    if (!entry) {
      const other = lock.modules[use.name];
      if (other) {
        // lockedModule only rejects an existing entry when the use site pins another version,
        // so use.version is always set here.
        add(use, 'A152',
          'use module ' + use.name + ' @' + use.version + ' is not the locked version: arcod.lock has @' + other.version,
          'pin @' + other.version + ', or lock the other version with `arcod deps add ' + use.name + '@' + use.version + ' --from <dir>`');
      } else {
        add(use, 'A152', 'use module ' + use.name + (use.version ? ' @' + use.version : '') + ' is not recorded in arcod.lock', depHint);
      }
      continue;
    }
    const dir = moduleDirectory(root, use.name, entry.version);
    const mismatches = verifyLockedModule(entry, dir);
    if (mismatches.length > 0) {
      add(use, 'A153',
        'module ' + use.name + '@' + entry.version + ' does not match arcod.lock: ' + mismatches.join('; '),
        'restore the vendored files or re-run `arcod deps add ' + use.name + '@' + entry.version + ' --from <dir>`');
      continue;
    }
    if (!entry.files.some((file) => file.path === 'main.arc')) {
      add(use, 'A155', 'module ' + use.name + '@' + entry.version + ' has no main.arc',
        'a vendored module keeps its entry in main.arc at the module directory root');
      continue;
    }
    const entryPath = join(dir, 'main.arc');
    const label = 'arc_modules/' + use.name + '/' + entry.version + '/main.arc';
    const cacheKey = use.name + '@' + entry.version;
    try {
      let found = loaded.get(cacheKey);
      if (!found) {
        const lines = loadModule(entryPath, { label });
        const module = parse(lines.source, label);
        found = { module };
        loaded.set(cacheKey, found);
      }
      const body = found.module;
      if (body.name !== use.name || body.version !== entry.version) {
        add(use, 'A155',
          'module ' + use.name + '@' + entry.version + ' declares ' + body.name + ' @' + body.version + ' in ' + label,
          'the module header must match its arcod.lock entry: rename the header or re-vendor the right module');
        continue;
      }
      // A module may itself name other modules. Those must be locked too:
      // the compiler never reaches the network on behalf of a dependency.
      let nestedMissing = false;
      for (const nested of body.uses) {
        if (nested.what !== 'module') continue;
        if (lockedModule(lock, nested.name, nested.version)) continue;
        nestedMissing = true;
        const other = lock.modules[nested.name];
        add(use, 'A152',
          'module ' + use.name + '@' + entry.version + ' uses module ' + nested.name + (nested.version ? ' @' + nested.version : '')
            + (other ? ', but arcod.lock has @' + other.version : ', which is not recorded in arcod.lock'),
          // An unversioned nested use follows the locked entry when one exists, so a problem here
          // always has either a pinned nested.version or no lock entry at all.
          'lock the dependency too with `arcod deps add ' + nested.name + '@' + (nested.version ?? '<version>') + ' --from <dir>`');
      }
      if (nestedMissing) continue;
      modules.push({ name: use.name, version: entry.version, module: body });
    } catch (error) {
      const where = error instanceof ParseError || error instanceof ModuleLoadError
        ? error.loc
        : null;
      const reason = (error as Error).message;
      add(use, 'A155', 'module ' + use.name + '@' + entry.version + ' cannot be loaded: ' + reason +
        (where ? ' (line ' + where.line + ', column ' + where.col + ')' : ''),
        'fix ' + label + '; check parses the module before any build');
    }
  }
  return { modules, problems };
}
