// B304: `arcod run` starts the project with an explicit `-f`, so compose never
// picks up a `docker-compose.override.yml`; the build also swaps the whole
// tree, so an override placed there would vanish on the next build. Together
// that left no way to bring a mock beside the services: it had to stay on the
// host behind host.docker.internal — exactly the route the python consumer
// failed on (#143). The override a user drops into `.arcod/build` is kept
// across a rebuild and passed as the second `-f`, after the base file.
import { copyFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

export const COMPOSE_BASE = 'docker-compose.yml';
export const COMPOSE_OVERRIDE = 'docker-compose.override.yml';
// B337: the author's patch lives beside main.arc under this name; a build
// copies it into .arcod/build under the compose override name, so every
// 090-style module no longer needs a manual cp step.
export const ROOT_COMPOSE_OVERRIDE = 'compose.override.yml';

export function composeBase(dir: string): string {
  return join(dir, COMPOSE_BASE);
}

export function composeOverride(dir: string): string {
  return join(dir, COMPOSE_OVERRIDE);
}

async function present(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null)) !== null;
}

export interface ComposeFiles {
  /** The build tree the project is started from. */
  dir: string;
  base: string;
  /** The user's patch beside the base file; null when there is none. */
  override: string | null;
}

// Compose merges files left to right: the base first, the override second. The
// order of the two `-f` flags is the contract, not a detail — swapped, the
// base would win and the patch would silently do nothing.
export function composeArgv(files: ComposeFiles, args: string[]): string[] {
  return [
    'compose',
    '-f',
    files.base,
    ...(files.override ? ['-f', files.override] : []),
    ...args,
  ];
}

export async function readComposeFiles(dir: string): Promise<ComposeFiles> {
  const base = composeBase(dir);
  const override = composeOverride(dir);
  return { dir, base, override: (await present(override)) ? override : null };
}

// An override is a patch, not a project: without the base file it describes
// nothing to start, and compose's own error names neither the file nor the
// fix. Read before the docker probe so the answer is the same on any host.
export async function composeTreeProblem(dir: string): Promise<string | null> {
  const base = await present(composeBase(dir));
  const override = await present(composeOverride(dir));
  if (base || !override) return null;
  return 'arcod run: ' + composeOverride(dir) + ' is an override, but there is no ' +
    composeBase(dir) + ' beside it; an override cannot start a project — run `arcod build` first';
}

// A rebuild publishes a fresh tree, so the override the user wrote would go
// with the old one. It is input, not build output: carry it into the tree
// about to be published.
export async function keepComposeOverride(dir: string, staging: string): Promise<boolean> {
  const source = composeOverride(dir);
  if (!(await present(source))) return false;
  await copyFile(source, composeOverride(staging));
  return true;
}

// A root compose.override.yml is the module input (B337): it is copied into
// the fresh tree after the build-tree override, so the author's file beside
// main.arc wins when both exist and survives every rebuild.
export async function copyRootComposeOverride(exampleDir: string, staging: string): Promise<boolean> {
  const source = join(exampleDir, ROOT_COMPOSE_OVERRIDE);
  if (!(await present(source))) return false;
  await copyFile(source, composeOverride(staging));
  return true;
}
