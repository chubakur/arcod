// B278 (issue #126): examples are modules, and a module may be several files.
// A test that parses main.arc directly sees only the entry file, so services
// that live in an included file vanish and the module looks incomplete. This
// helper loads the whole module the same way the CLI does and keeps the line
// table, so a failing case can still name the file that wrote the line.
import { join } from 'node:path';
import { loadModule, locate, mapLoc, ModuleLoadError, type LoadedModule } from '../../src/modules.ts';
import { parse } from '../../src/parser.ts';
import type { ModuleNode } from '../../src/ast.ts';
import type { Diagnostic } from '../../src/diagnostics.ts';

export interface ExampleModule {
  loaded: LoadedModule;
  mod: ModuleNode;
  /** Diagnostic moved to the file and line that wrote it. */
  map(diag: Diagnostic): Diagnostic;
  /** File and line a concatenated-source line came from. */
  locate(line: number): { file: string; line: number };
}

export function loadExample(dir: string, label = 'main.arc'): ExampleModule {
  const loaded = loadModule(join(dir, 'main.arc'), { label });
  const mod = parse(loaded.source, label);
  return {
    loaded,
    mod,
    map: (diag) => mapLoc(loaded, diag),
    locate: (line) => locate(loaded, line),
  };
}

export { ModuleLoadError };
