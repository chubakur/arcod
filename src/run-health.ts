// `docker compose up -d` answers 0 as soon as the containers are created, so
// `arcod run --detach` used to report success even when a service crashed on
// its first second (a migration with a different plan, a missing env var).
// This module reads the states of the project's containers and picks the ones
// that are not serving, so the command can print the reason instead of only
// pointing at `docker compose logs`.
import { spawnSync } from 'node:child_process';
import { composeArgv, type ComposeFiles } from './compose-files.ts';

/** One row of `docker compose ps`, reduced to the facts a run needs. */
export interface ContainerState {
  service: string;
  state: string;
  exitCode?: number;
}

type Spawn = typeof spawnSync;

/** States that mean the container is neither up nor on its way up. */
const BROKEN = new Set(['exited', 'dead', 'restarting', 'removing', 'paused']);

/** States that are still deciding; a run waits for them before it judges. */
const PENDING = new Set(['created', 'starting']);

function row(raw: unknown): ContainerState | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const record = raw as Record<string, unknown>;
  // compose v2 writes PascalCase keys; a plugin build once wrote lowercase.
  const service = record.Service ?? record.service;
  const state = record.State ?? record.state;
  if (typeof service !== 'string' || service === '') return null;
  const code = record.ExitCode ?? record.exitCode;
  return {
    service,
    state: typeof state === 'string' && state !== '' ? state.toLowerCase() : 'unknown',
    ...(typeof code === 'number' ? { exitCode: code } : {}),
  };
}

/**
 * Parses both shapes compose answers with: one JSON object per line (the
 * common one) and a single JSON array (older plugins). Anything else is not a
 * claim about a service, so it is skipped rather than thrown.
 */
export function parseComposePs(text: string): ContainerState[] {
  const trimmed = text.trim();
  if (trimmed === '') return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return Array.isArray(parsed) ? parsed.map(row).filter((r): r is ContainerState => r !== null) : [];
    } catch {
      return [];
    }
  }
  const out: ContainerState[] = [];
  for (const line of trimmed.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    try {
      const parsed = row(JSON.parse(line));
      if (parsed) out.push(parsed);
    } catch {
      // A warning line on stdout is not a container; the caller has no names
      // to report if the whole output is unparsable.
    }
  }
  return out;
}

export function brokenServices(states: ContainerState[]): ContainerState[] {
  return states.filter((s) => BROKEN.has(s.state));
}

export function pendingServices(states: ContainerState[]): ContainerState[] {
  return states.filter((s) => PENDING.has(s.state));
}

/** `docker compose ps` for the built project; null when docker cannot answer. */
export function readServiceStates(files: ComposeFiles, spawn: Spawn = spawnSync): ContainerState[] | null {
  const child = spawn('docker', composeArgv(files, ['ps', '--format', 'json']), {
    cwd: files.dir,
    encoding: 'utf8',
    env: process.env,
  });
  if (child.error) return null;
  if (child.status !== 0) return null;
  return parseComposePs(String(child.stdout ?? ''));
}

/** The last lines the dead container wrote; '' when docker has nothing to say. */
export function serviceLogTail(files: ComposeFiles, service: string, spawn: Spawn = spawnSync, lines = 20): string {
  const child = spawn('docker', composeArgv(files, ['logs', '--tail', String(lines), service]), {
    cwd: files.dir,
    encoding: 'utf8',
    env: process.env,
  });
  if (child.error) return '';
  const text = String(child.stdout ?? '');
  return text.replace(/\s+$/, '');
}

export interface WatchOptions {
  /** The base file and the user's override; both `-f` flags, in that order. */
  files: ComposeFiles;
  /** How long a state still on its way up is waited for. */
  waitMs?: number;
  /** How often the states are read while waiting. */
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  spawn?: Spawn;
  logLines?: number;
  write?: (line: string) => void;
}

export interface WatchResult {
  /** Containers that are not serving; empty when the project is up. */
  broken: ContainerState[];
  /** A line per dead service, with its log tail; empty when all is well. */
  report: string[];
  /** False when docker could not describe the project (older compose). */
  known: boolean;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Waits (briefly) for containers that are still starting, then answers which
 * ones failed. A compose build without `ps --format json` answers
 * `known: false`: the run keeps its old behaviour instead of inventing a
 * verdict.
 */
export async function watchRun(options: WatchOptions): Promise<WatchResult> {
  const spawn = options.spawn ?? spawnSync;
  const waitMs = options.waitMs ?? 10_000;
  const pollMs = options.pollMs ?? 500;
  const sleep = options.sleep ?? defaultSleep;
  const write = options.write ?? ((line: string) => console.error(line));
  const started = Date.now();

  let states = readServiceStates(options.files, spawn);
  if (states === null) return { broken: [], report: [], known: false };

  // A container that is still being created has not failed yet; the crash we
  // are looking for happens a moment after compose returns.
  while (states.length > 0 && pendingServices(states).length > 0 && Date.now() - started < waitMs) {
    await sleep(pollMs);
    const next = readServiceStates(options.files, spawn);
    if (next === null) break;
    states = next;
  }

  const broken = brokenServices(states);
  if (broken.length === 0) return { broken, report: [], known: true };

  const report: string[] = [];
  for (const service of broken) {
    const code = service.exitCode === undefined ? '' : ' (code ' + service.exitCode + ')';
    report.push('arcod run: service ' + service.service + ' is ' + service.state + code + ' — it is not serving');
    const tail = serviceLogTail(options.files, service.service, spawn, options.logLines ?? 20);
    if (tail === '') {
      report.push('  (docker kept no log for it; `arcod run --down` and start again in the foreground for the full stream)');
    } else {
      for (const line of tail.split(/\r?\n/)) report.push('  | ' + line);
    }
  }
  report.push('arcod run: the project is not up; `arcod run --down` removes the stopped containers');
  for (const line of report) write(line);
  return { broken, report, known: true };
}
