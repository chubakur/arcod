// B396 slice 5: a resolved `use module` is emitted into the build tree.
//
// The compiler never fetches a module: check proved the vendored copy matches
// arcod.lock, so the build only generates code for what is already on disk.
// Every internal service of the module gets its own context under
// modules/<name>/<version>/<serviceKey>/, named like a module's own services
// (`service`, later `service-<kebab>`), and its impl/ bodies come from the
// vendored module directory, not from the consuming project.
import { createHash } from 'node:crypto';
import type { ModuleNode, ServiceNode } from './ast.ts';
import { emitService } from './emit/service.ts';
import { arcodioStreamSource } from './emit/arcodio-stream.ts';
import { arcodioVectorSource } from './emit/arcodio-vector.ts';
import { arcodioIdentitySource } from './emit/arcodio-identity.ts';
import { arcodioQueueSource, arcodioSource } from './emit/arcodio.ts';
import { arcodioBlobSource } from './emit/arcodio-blob.ts';
import { arcodioPgSource } from './emit/arcodio-pg.ts';
import { arcodioMysqlSource } from './emit/arcodio-mysql.ts';
import { arcodioOlapSource } from './emit/arcodio-olap.ts';
import { arcodioMailSource } from './emit/arcodio-mail.ts';
import { pythonArcodio, pythonDockerfile, pythonMain, pythonUnsupported } from './emit/python.ts';
import { pythonSqlModule } from './emit/python-sql.ts';
import { goBlobBound, goDockerfile, goIdentityBound, goMailBound, goMod, goOlapBound, goOps, goOutboxActive, goPatternCollisions, goQueueBound, goSqlBound, goStreamBound, goUnsupported, goVectorBound, goMain } from './emit/go.ts';
import { kebab } from './plan.ts';
import { moduleDirectory } from './lockfile.ts';
import { entitiesFromBodies, migrationPlans } from './migrate.ts';
import { dialectNamed } from './dialects.ts';
import { olapTablesFromTypes, olapUseOptions } from './emit/olap.ts';
import type { ProviderRegistry } from './registry.ts';
import type { UsedModules } from './used-modules.ts';

export interface LoadedBodies {
  bodies: Record<string, string>;
  imports?: string[];
  helpers?: string[];
}

export interface BundleUsedModulesOptions {
  reference?: boolean;
  dialect?: 'mysql' | 'postgres';
  guards?: 'enforce' | 'off';
  registry?: ProviderRegistry;
  // Readers live in build.ts: they own the project/module impl layout and
  // sandbox rules, so the bundle passes the same evidence a normal build does.
  nodeImpl?: (root: string, services: string[]) => Promise<{ bodies?: Record<string, string>; lib?: string }>;
  pythonBodies?: (root: string, services: string[], single: boolean) => Promise<LoadedBodies[]>;
  goBodies?: (root: string, services: string[], single: boolean) => Promise<LoadedBodies[]>;
}

export interface BundledModuleEntry {
  name: string;
  version: string;
  service: string;
  language: string;
  file: string;
  sha256: string;
}

export class BundleError extends Error {}

// The directory key a module service gets inside its bundle: the first keeps
// `service`, later ones `service-<kebab>` — the same convention buildExample
// uses for a module's own services.
export function bundleServiceKey(svc: { name: string }, index: number): string {
  return index === 0 ? 'service' : 'service-' + kebab(svc.name);
}

function pythonCarries(mod: ModuleNode, svc: ServiceNode): boolean {
  const hasKv = svc.uses.some((use) => use.capability === 'kv' || use.capability.endsWith('.kv'));
  const hasSql = svc.uses.some((use) => use.capability === 'sql' || use.capability.endsWith('.sql'));
  const hasQueue = svc.uses.some((use) => use.capability === 'queue' || use.capability.endsWith('.queue')) || svc.contract.some((op) => op.kind === 'job');
  const hasRemote = mod.services.some((item) => item.external);
  const hasBlob = svc.uses.some((use) => use.capability === 'blob' || use.capability.endsWith('.blob'));
  const hasMixedKv = hasSql && hasKv;
  const hasOlap = svc.uses.some((use) => use.capability === 'olap' || use.capability.endsWith('.olap'));
  const hasVector = svc.uses.some((use) => use.capability === 'vector' || use.capability.endsWith('.vector'));
  return hasKv || hasQueue || hasRemote || hasBlob || hasMixedKv || hasOlap || hasVector;
}

export async function bundleUsedModules(
  root: string,
  used: UsedModules,
  options: BundleUsedModulesOptions = {},
): Promise<{ files: Array<[string, string]>; entries: BundledModuleEntry[] }> {
  const files: Array<[string, string]> = [];
  const entries: BundledModuleEntry[] = [];
  const emit = (path: string, name: string, version: string, svc: ServiceNode, language: string, source: string): void => {
    files.push([path, source]);
    if (entries.some((item) => item.name === name && item.version === version && item.service === svc.name)) return;
    entries.push({ name, version, service: svc.name, language, file: path, sha256: createHash('sha256').update(source).digest('hex') });
  };
  for (const item of used.modules) {
    const dir = moduleDirectory(root, item.name, item.version);
    const services = item.module.services.filter((svc) => !svc.external);
    const names = services.map((svc) => svc.name);
    const single = services.length <= 1;
    let nodeBodies: Record<string, string> | undefined;
    let nodeLib: string | undefined;
    let pythonLoaded: LoadedBodies[] | undefined;
    let goLoaded: LoadedBodies[] | undefined;
    if (!options.reference) {
      const nodeImpl = options.nodeImpl ? await options.nodeImpl(dir, names) : undefined;
      nodeBodies = nodeImpl?.bodies;
      nodeLib = nodeImpl?.lib;
      if (services.some((svc) => (svc.language ?? 'node') === 'python')) {
        pythonLoaded = options.pythonBodies ? await options.pythonBodies(dir, names, single) : undefined;
      }
      if (services.some((svc) => (svc.language ?? 'node') === 'go')) {
        goLoaded = options.goBodies ? await options.goBodies(dir, names, single) : undefined;
      }
    }
    for (const [index, svc] of services.entries()) {
      const key = bundleServiceKey(svc, index);
      const base = 'modules/' + item.name + '/' + item.version + '/' + key + '/';
      const language = svc.language ?? 'node';
      if (language === 'node') {
        const source = emitService(item.module, {
          reference: options.reference,
          dialect: options.dialect,
          guards: options.guards,
          registry: options.registry,
          impl: nodeBodies,
          implLib: nodeLib,
          service: svc.name,
        });
        emit(base + 'index.mjs', item.name, item.version, svc, language, source);
        continue;
      }
      if (language === 'python') {
        const missing = pythonUnsupported(item.module, svc);
        if (missing.length > 0) throw new BundleError('module ' + item.name + '@' + item.version + ': service ' + svc.name + ' asks for python, but the Python kit does not carry ' + missing.join(', '));
        const loaded = pythonLoaded?.[index] ?? { bodies: {}, imports: [] };
        const hasSql = svc.uses.some((use) => use.capability === 'sql' || use.capability.endsWith('.sql'));
        const carries = pythonCarries(item.module, svc);
        emit(base + 'main.py', item.name, item.version, svc, language, pythonMain(item.module, svc, loaded.bodies, loaded.imports ?? [], options.guards !== 'off'));
        emit(base + 'Dockerfile', item.name, item.version, svc, language, pythonDockerfile(carries, hasSql ? (options.dialect ?? 'mysql') : null, svc.uses.some((use) => use.capability === 'vector' || use.capability.endsWith('.vector'))));
        if (carries) emit(base + 'arcodio.py', item.name, item.version, svc, language, pythonArcodio(item.module, svc));
        if (hasSql) {
          const declared = item.module.types.filter((decl) => decl.type.kind === 'record').map((decl) => decl.name);
          emit(base + 'arcodsql.py', item.name, item.version, svc, language, pythonSqlModule(item.module, svc, options.dialect ?? 'mysql', entitiesFromBodies(loaded.bodies, declared)));
        }
        continue;
      }
      if (language === 'go') {
        const missing = goUnsupported(item.module, svc, options.dialect ?? 'mysql');
        if (missing.length > 0) throw new BundleError('module ' + item.name + '@' + item.version + ': service ' + svc.name + ' asks for go, but the Go kit does not carry ' + missing.join(', '));
        const collisions = goPatternCollisions(item.module, svc);
        if (collisions.length > 0) throw new BundleError('Go ServeMux would panic on ' + collisions.join('; '));
        const loaded = goLoaded?.[index] ?? { bodies: {}, helpers: [] };
        const dialect = options.dialect ?? 'mysql';
        const declared = item.module.types.filter((decl) => decl.type.kind === 'record').map((decl) => decl.name);
        const goTables = Object.fromEntries(item.module.types.filter((decl) => decl.type.kind === 'record').map((decl) => [decl.name, decl.name.toLowerCase()]));
        // The module's own DDL and record tables: a bundled Go SQL service
        // applies its changelog on start and resolves record-typed verbs the
        // same way the build does for the application (B397).
        const goMigrations = goSqlBound(svc)
          ? migrationPlans(item.module, svc, { dialect: dialectNamed(dialect), entities: entitiesFromBodies(loaded.bodies, declared) })
              .flatMap((entry) => entry.plan.migrations)
              .map((m) => ({ version: m.version, name: m.name, checksum: m.checksum, up: m.up }))
          : [];
        const olapUse = svc.uses.find((use) => use.capability.replace(/^arcod\.std\./, '') === 'olap');
        const goOlapTables = goOlapBound(svc) && olapUse
          ? olapTablesFromTypes(item.module.types, olapUseOptions(olapUse.params)).tables
          : [];
        emit(base + 'main.go', item.name, item.version, svc, language, goMain(item.module, svc, options.guards !== 'off'));
        emit(base + 'ops.go', item.name, item.version, svc, language, goOps(item.module, svc, loaded.bodies, loaded.helpers ?? []));
        emit(base + 'arcodio/arcodio.go', item.name, item.version, svc, language, arcodioSource());
        if (goIdentityBound(svc)) emit(base + 'arcodio/identity.go', item.name, item.version, svc, language, arcodioIdentitySource());
        if (goQueueBound(svc)) emit(base + 'arcodio/queue.go', item.name, item.version, svc, language, arcodioQueueSource(goOutboxActive(svc)));
        if (goBlobBound(svc)) emit(base + 'arcodio/blob.go', item.name, item.version, svc, language, arcodioBlobSource());
        if (goSqlBound(svc) && dialect === 'mysql' && !goVectorBound(svc)) {
          // goSqlBound(svc) is true here, so the sql use (and its alias) exists.
          emit(base + 'arcodio/mysql.go', item.name, item.version, svc, language, arcodioMysqlSource(goMigrations, svc.name, goTables, svc.migrations !== 'manual', svc.uses.find((use) => use.capability === 'sql' || use.capability.endsWith('.sql'))!.alias));
        } else if (goSqlBound(svc) || goVectorBound(svc)) {
          emit(base + 'arcodio/pg.go', item.name, item.version, svc, language, arcodioPgSource(goMigrations, svc.name, goTables, svc.migrations !== 'manual', svc.uses.find((use) => use.capability === 'sql' || use.capability.endsWith('.sql'))?.alias ?? ''));
        }
        if (goVectorBound(svc)) emit(base + 'arcodio/vector.go', item.name, item.version, svc, language, arcodioVectorSource());
        if (goStreamBound(svc)) emit(base + 'arcodio/stream.go', item.name, item.version, svc, language, arcodioStreamSource(goIdentityBound(svc)));
        if (goOlapBound(svc)) emit(base + 'arcodio/olap.go', item.name, item.version, svc, language, arcodioOlapSource(goOlapTables));
        if (goMailBound(svc)) emit(base + 'arcodio/mail.go', item.name, item.version, svc, language, arcodioMailSource());
        emit(base + 'go.mod', item.name, item.version, svc, language, goMod(svc));
        emit(base + 'Dockerfile', item.name, item.version, svc, language, goDockerfile());
      }
    }
  }
  if (entries.length > 0) {
    files.push(['modules.json', JSON.stringify({ modules: entries }, null, 2) + '\n']);
  }
  return { files, entries };
}

