// Workflow run persistence and driver (B395, slice 2b).
//
// The state machine in src/workflow.ts is pure; this file is the thin layer
// that loads a run from the service store, executes its ready steps through
// an injected executor, saves after every transition (so a crash resumes
// from the last finished attempt) and announces the terminal state through
// the outbox. The store shape is the one generated services already have:
// get/set/scan plus outboxAppend on the sql driver.
import type { WorkflowNode, WorkflowStepNode } from './ast.ts';
import {
  WORKFLOW_RUN_PREFIX,
  beginWorkflowStep,
  decodeWorkflowRun,
  encodeWorkflowRun,
  finishWorkflowStep,
  readyWorkflowSteps,
  workflowRunKey,
  workflowStepInput,
  type WorkflowRun,
} from './workflow.ts';

export interface WorkflowStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
  scan(prefix: string): Promise<Array<{ key: string; value: string }>>;
  outboxAppend?(id: string, topic: string, payload: string, dueAt?: number): Promise<unknown>;
}

export async function loadWorkflowRun(store: WorkflowStore, id: string): Promise<WorkflowRun | null> {
  const raw = await store.get(workflowRunKey(id));
  return raw === null ? null : decodeWorkflowRun(String(raw));
}

export async function saveWorkflowRun(store: WorkflowStore, run: WorkflowRun): Promise<void> {
  await store.set(workflowRunKey(run.id), encodeWorkflowRun(run));
}

// Every readable run, oldest first. A malformed or foreign record is skipped
// rather than failing the whole sweep: one bad row must not stop recovery.
export async function listWorkflowRuns(store: WorkflowStore, workflow?: string): Promise<WorkflowRun[]> {
  const rows = await store.scan(WORKFLOW_RUN_PREFIX);
  const runs: WorkflowRun[] = [];
  for (const row of rows) {
    if (!row.key.startsWith(WORKFLOW_RUN_PREFIX)) continue;
    const run = decodeWorkflowRun(String(row.value));
    if (!run) continue;
    if (workflow !== undefined && run.workflow !== workflow) continue;
    runs.push(run);
  }
  runs.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  return runs;
}

// Stable idempotency key for a step attempt: a retried or recovered attempt
// with the same number is the same logical call.
export function workflowStepIdempotencyKey(run: WorkflowRun, step: string, attempt: number): string {
  return 'workflow:' + run.id + ':' + step + ':' + attempt;
}

export interface WorkflowStepResult {
  ok: boolean;
  output?: unknown;
  error?: string;
}

export interface WorkflowStepContext {
  runId: string;
  attempt: number;
  idempotencyKey: string;
  now: number;
  // Ports wired from the needs' outputs, keyed by parameter name.
  input: Record<string, unknown>;
}

export type WorkflowStepExecutor = (step: WorkflowStepNode, ctx: WorkflowStepContext) => Promise<WorkflowStepResult>;

export interface WorkflowDriveDeps {
  store: WorkflowStore;
  execute: WorkflowStepExecutor;
  now?: () => number;
}

export interface WorkflowStepOutcome {
  step: string;
  attempt: number;
  ok: boolean;
  error?: string;
}

// Drive one run until it is terminal, waiting on a timer, or out of ready
// steps. Each transition is persisted before the side effect and after it,
// so a crash leaves a `running` step that recoverWorkflowRun resets.
export async function advanceWorkflowRun(
  wf: WorkflowNode,
  run: WorkflowRun,
  deps: WorkflowDriveDeps,
  outcomes: WorkflowStepOutcome[] = [],
): Promise<WorkflowRun> {
  const now = deps.now ?? Date.now;
  await saveWorkflowRun(deps.store, run);
  while (run.status === 'running') {
    const ready = readyWorkflowSteps(wf, run, now());
    if (ready.length === 0) break;
    let progressed = false;
    for (const name of ready) {
      if (run.status !== 'running') break;
      const step = wf.steps.find((item) => item.name === name);
      if (!step || !beginWorkflowStep(run, name, now())) continue;
      progressed = true;
      const attempt = run.steps[name].attempts;
      const key = workflowStepIdempotencyKey(run, name, attempt);
      await saveWorkflowRun(deps.store, run);
      let result: WorkflowStepResult;
      const input = workflowStepInput(wf, step, run);
      try {
        result = await deps.execute(step, { runId: run.id, attempt, idempotencyKey: key, now: now(), input });
      } catch (error) {
        result = { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      finishWorkflowStep(wf, run, name, Boolean(result && result.ok), now(), result ? result.output : undefined);
      outcomes.push({ step: name, attempt, ok: Boolean(result && result.ok), ...(result && result.error ? { error: result.error } : {}) });
      await saveWorkflowRun(deps.store, run);
    }
    if (!progressed) break;
  }
  if (run.status !== 'running') await notifyWorkflowFinished(deps.store, run);
  return run;
}

// A crash can leave a step `running` with no worker behind it. The failed
// attempt did not finish, so its attempt slot is returned and the step is
// due immediately; the deterministic idempotency key keeps the retry safe.
export function recoverWorkflowStep(wf: WorkflowNode, run: WorkflowRun, now: number): boolean {
  let changed = false;
  for (const step of wf.steps) {
    const state = run.steps[step.name];
    if (!state || state.status !== 'running') continue;
    state.status = 'pending';
    state.attempts = Math.max(0, state.attempts - 1);
    state.dueAt = now;
    changed = true;
  }
  if (changed) run.updatedAt = now;
  return changed;
}

export async function recoverWorkflowRuns(
  store: WorkflowStore,
  workflows: WorkflowNode[],
  now = Date.now(),
): Promise<string[]> {
  const byName = new Map(workflows.map((wf) => [wf.name, wf]));
  const recovered: string[] = [];
  for (const run of await listWorkflowRuns(store)) {
    if (run.status !== 'running') continue;
    const wf = byName.get(run.workflow);
    if (!wf) continue;
    if (!recoverWorkflowStep(wf, run, now)) continue;
    await saveWorkflowRun(store, run);
    recovered.push(run.id);
  }
  return recovered;
}

// Earliest dueAt among pending steps of running runs: the scheduler sleeps
// until this instant. null means nothing is waiting on a timer.
export function nextWorkflowWakeAt(runs: WorkflowRun[]): number | null {
  let next: number | null = null;
  for (const run of runs) {
    if (run.status !== 'running') continue;
    for (const state of Object.values(run.steps)) {
      if (state.status !== 'pending' || state.dueAt === null) continue;
      if (next === null || state.dueAt < next) next = state.dueAt;
    }
  }
  return next;
}

export function dueWorkflowRuns(runs: WorkflowRun[], now: number): WorkflowRun[] {
  return runs.filter((run) => {
    if (run.status !== 'running') return false;
    return Object.values(run.steps).some((state) => state.status === 'pending' && (state.dueAt === null || state.dueAt <= now));
  });
}

export function workflowOutboxTopic(run: WorkflowRun): string {
  return 'workflow.' + run.workflow + '.' + run.status;
}

export function workflowOutboxId(run: WorkflowRun): string {
  return 'workflow.run:' + run.id + ':' + run.status;
}

// Publish the terminal state once. The marker key makes the call idempotent
// across retries and restarts even though the outbox itself is at-least-once.
export async function notifyWorkflowFinished(store: WorkflowStore, run: WorkflowRun): Promise<boolean> {
  if (run.status === 'running') return false;
  const marker = 'workflow:notified:' + run.id;
  if (await store.get(marker)) return false;
  if (store.outboxAppend) {
    const payload = JSON.stringify({
      runId: run.id,
      workflow: run.workflow,
      status: run.status,
      steps: Object.fromEntries(Object.entries(run.steps).map(([name, state]) => [name, state.status])),
      updatedAt: run.updatedAt,
    });
    await store.outboxAppend(workflowOutboxId(run), workflowOutboxTopic(run), payload);
  }
  await store.set(marker, String(run.updatedAt));
  return Boolean(store.outboxAppend);
}
