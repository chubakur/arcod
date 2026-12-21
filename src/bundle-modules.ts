// B396 slice 5a: a resolved `use module` is emitted into the build tree.
//
// The compiler never fetches a module: check proved the vendored copy matches
// arcod.lock, so the build only generates code for what is already on disk.
// Every internal service of the module gets its own context under
// modules/<name>/<version>/<serviceKey>/, named like a module's own services
// (`service`, later `service-<kebab>`), and its impl/ bodies come from the
// vendored module directory, not from the consuming project.
import { createHash } from 'node:crypto';
import { emitService } from './emit/service.ts';
import { kebab } from './plan.ts';
import { moduleDirectory } from './lockfile.ts';
import type { ProviderRegistry } from './registry.ts';
import type { UsedModules } from './used-modules.ts';

export interface BundleUsedModulesOptions {
  reference?: boolean;
  dialect?: 'mysql' | 'postgres';
  guards?: 'enforce' | 'off';
  registry?: ProviderRegistry;
  bodiesFor?: (root: string, services: string[]) => Promise<Record<string, string> | undefined>;
  libFor?: (root: string) => Promise<string | undefined>;
}

export interface BundledModuleEntry {
  name: string;
  version: string;
  service: string;
  language: string;
  file: string;
  sha256: string;
}

// The directory key a module service gets inside its bundle: the first keeps
// `service`, later ones `service-<kebab>` — the same convention buildExample
// uses for a module's own services.
export function bundleServiceKey(svc: { name: string }, index: number): string {
  return index === 0 ? 'service' : 'service-' + kebab(svc.name);
}

export async function bundleUsedModules(
  root: string,
  used: UsedModules,
  options: BundleUsedModulesOptions = {},
): Promise<{ files: Array<[string, string]>; entries: BundledModuleEntry[] }> {
  const files: Array<[string, string]> = [];
  const entries: BundledModuleEntry[] = [];
  for (const item of used.modules) {
    const dir = moduleDirectory(root, item.name, item.version);
    const services = item.module.services.filter((svc) => !svc.external);
    const names = services.map((svc) => svc.name);
    const bodies = options.reference || !options.bodiesFor ? undefined : await options.bodiesFor(dir, names);
    const lib = options.libFor ? await options.libFor(dir) : undefined;
    for (const [index, svc] of services.entries()) {
      // Slice 5a bundles the Node emitter. A python/go service of a module is
      // still emitted by its own kit slices; skipping here keeps the build
      // honest instead of writing a Node service for a language: python clause.
      if ((svc.language ?? 'node') !== 'node') continue;
      const key = bundleServiceKey(svc, index);
      const file = 'modules/' + item.name + '/' + item.version + '/' + key + '/index.mjs';
      const source = emitService(item.module, {
        reference: options.reference,
        dialect: options.dialect,
        guards: options.guards,
        registry: options.registry,
        impl: bodies,
        implLib: lib,
        service: svc.name,
      });
      files.push([file, source]);
      entries.push({
        name: item.name,
        version: item.version,
        service: svc.name,
        language: svc.language ?? 'node',
        file,
        sha256: createHash('sha256').update(source).digest('hex'),
      });
    }
  }
  if (entries.length > 0) {
    files.push(['modules.json', JSON.stringify({ modules: entries }, null, 2) + '\n']);
  }
  return { files, entries };
}
