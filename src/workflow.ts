// Durable workflow run state (B395, slice 1).
//
// A workflow is a declared DAG of steps with retries and onFail policies. The
// runtime executes it itself (RFC docs/rfc-workflow.md, option B): the state
// below is what a run persists in kv/sql -- one record per run with every
// step's status, attempt count and scheduled time -- and the pure helpers
// decide which steps are ready, how a failure retries or skips, and when the
// run is terminal. Keeping this layer free of IO makes the semantics testable
// and lets Node, Go and Python runners agree on them.
import type { WorkflowNode, WorkflowStepNode } from './ast.ts';

export const WORKFLOW_RUN_PREFIX = 'workflow:run:';

export type WorkflowStepStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped';
export type WorkflowRunStatus = 'running' | 'succeeded' | 'failed';

export interface WorkflowStepRun {
  status: WorkflowStepStatus;
  // Attempts started so far, including the first one.
  attempts: number;
  // Epoch milliseconds before which the step must not start (timer/backoff);
  // null means immediately.
  dueAt: number | null;
  // Output of the last successful attempt, handed to dependent steps.
  output?: unknown;
}

export interface WorkflowRun {
  id: string;
  workflow: string;
  status: WorkflowRunStatus;
  steps: Record<string, WorkflowStepRun>;
  createdAt: number;
  updatedAt: number;
}

export function createWorkflowRun(wf: WorkflowNode, id: string, now: number): WorkflowRun {
  const steps: Record<string, WorkflowStepRun> = {};
  for (const step of wf.steps) {
    steps[step.name] = { status: 'pending', attempts: 0, dueAt: null };
  }
  return { id, workflow: wf.name, status: 'running', steps, createdAt: now, updatedAt: now };
}

export function workflowStep(wf: WorkflowNode, name: string): WorkflowStepNode | null {
  return wf.steps.find((step) => step.name === name) ?? null;
}

// A step with no retry budget runs once: retry: 2 means up to three attempts.
function allowedAttempts(step: WorkflowStepNode): number {
  return 1 + Math.max(0, step.retry ?? 0);
}

// A failed attempt does not hammer its dependency: the next one is scheduled
// through the step's persisted dueAt with the same exponential delay the
// queue uses (250 ms doubling, capped at 30 s).
export const WORKFLOW_RETRY_BASE_MS = 250;
export const WORKFLOW_RETRY_MAX_MS = 30000;

export function workflowRetryDelay(attempt: number): number {
  const exponent = Math.min(20, Math.max(0, Math.trunc(attempt) - 1));
  return Math.min(WORKFLOW_RETRY_MAX_MS, WORKFLOW_RETRY_BASE_MS * 2 ** exponent);
}

// Steps that may start now: pending, due, and every need succeeded.
export function readyWorkflowSteps(wf: WorkflowNode, run: WorkflowRun, now = run.updatedAt): string[] {
  if (run.status !== 'running') return [];
  const ready: string[] = [];
  for (const step of wf.steps) {
    const state = run.steps[step.name];
    if (!state || state.status !== 'pending') continue;
    if (state.dueAt !== null && state.dueAt > now) continue;
    if (!step.needs.every((need) => run.steps[need]?.status === 'succeeded')) continue;
    ready.push(step.name);
  }
  return ready;
}

// Move a ready step to running and count the attempt. A step that is not
// ready is refused instead of started twice by two workers.
export function beginWorkflowStep(run: WorkflowRun, name: string, now: number): boolean {
  const state = run.steps[name];
  if (!state || state.status !== 'pending') return false;
  state.status = 'running';
  state.attempts += 1;
  state.dueAt = null;
  run.updatedAt = now;
  return true;
}

// Apply a finished attempt. A failure retries while attempts remain: the next
// attempt waits for its backoff in dueAt, so a scheduler can sleep until then.
// After the budget onFail decides: skip marks the step skipped, continue
// leaves it failed for its branch while independent steps keep running, and
// stop (or no policy) fails the whole run.
export function finishWorkflowStep(
  wf: WorkflowNode,
  run: WorkflowRun,
  name: string,
  ok: boolean,
  now: number,
  output?: unknown,
): void {
  const step = workflowStep(wf, name);
  const state = run.steps[name];
  if (!step || !state || state.status !== 'running') return;
  if (ok) {
    state.status = 'succeeded';
    if (output !== undefined) state.output = output;
  } else if (state.attempts < allowedAttempts(step)) {
    state.status = 'pending';
    state.dueAt = now + workflowRetryDelay(state.attempts);
    delete state.output;
  } else if (step.onFail === 'skip') {
    delete state.output;
    state.status = 'skipped';
  } else {
    state.status = 'failed';
  }
  run.updatedAt = now;
  settleWorkflowRun(wf, run, now);
}

// Propagate skip: a step whose need ended skipped or failed without a
// continue policy can never satisfy its dependencies and is skipped too.
export function settleWorkflowRun(wf: WorkflowNode, run: WorkflowRun, now = run.updatedAt): void {
  let changed = true;
  while (changed) {
    changed = false;
    for (const step of wf.steps) {
      const state = run.steps[step.name];
      if (!state || state.status !== 'pending') continue;
      const blocked = step.needs.some((need) => {
        const needState = run.steps[need];
        // A failed or skipped producer never delivers its port, whatever its
        // onFail: continue only keeps unrelated branches running.
        return !needState || needState.status === 'skipped' || needState.status === 'failed';
      });
      if (blocked) {
        state.status = 'skipped';
        changed = true;
      }
    }
  }
  const states = Object.values(run.steps);
  if (run.status === 'running') {
    if (states.some((state) => state.status === 'failed' && !continues(wf, run, state))) {
      run.status = 'failed';
    } else if (!states.some((state) => state.status === 'pending' || state.status === 'running')) {
      run.status = states.some((state) => state.status === 'failed') ? 'failed' : 'succeeded';
    }
  }
  run.updatedAt = now;
}

// A failed step only keeps the run alive when its onFail is continue; the
// state itself does not name the step, so callers check by name.
function continues(wf: WorkflowNode, run: WorkflowRun, state: WorkflowStepRun): boolean {
  for (const [name, item] of Object.entries(run.steps)) {
    if (item !== state) continue;
    return workflowStep(wf, name)?.onFail === 'continue';
  }
  return false;
}

// Data travels through typed ports: a step's parameter takes the output of
// the step in its needs whose return type names the same type. A031 already
// guarantees one producer per port at check time; a missing output (an old
// record or a failed producer) simply leaves the parameter out.
function portTypeName(type: { kind: string; name?: string } | null | undefined): string | null {
  return type && type.kind === 'named' && typeof type.name === 'string' ? type.name : null;
}

export function workflowStepInput(
  wf: WorkflowNode,
  step: WorkflowStepNode,
  run: WorkflowRun,
): Record<string, unknown> {
  const input: Record<string, unknown> = {};
  for (const param of step.params) {
    const want = portTypeName(param.type);
    if (!want) continue;
    for (const need of step.needs) {
      const producer = workflowStep(wf, need);
      const state = run.steps[need];
      if (!producer || !state || state.status !== 'succeeded') continue;
      if (portTypeName(producer.returns) !== want) continue;
      if (state.output !== undefined) input[param.name] = state.output;
      break;
    }
  }
  return input;
}

// Persistence shape (slice 2): one JSON record per run under
// `workflow:run:<id>` in the service store, versioned so a future runner can
// migrate old records instead of guessing.
export const WORKFLOW_RUN_VERSION = 1;

export function workflowRunKey(id: string): string {
  return WORKFLOW_RUN_PREFIX + id;
}

export function encodeWorkflowRun(run: WorkflowRun): string {
  return JSON.stringify({ v: WORKFLOW_RUN_VERSION, run });
}

const STEP_STATUSES: WorkflowStepStatus[] = ['pending', 'running', 'succeeded', 'failed', 'skipped'];
const RUN_STATUSES: WorkflowRunStatus[] = ['running', 'succeeded', 'failed'];

export function decodeWorkflowRun(text: string): WorkflowRun | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const envelope = parsed as { v?: unknown; run?: unknown };
  if (envelope.v !== WORKFLOW_RUN_VERSION || !envelope.run || typeof envelope.run !== 'object') return null;
  const run = envelope.run as Partial<WorkflowRun>;
  if (typeof run.id !== 'string' || typeof run.workflow !== 'string') return null;
  if (!RUN_STATUSES.includes(run.status as WorkflowRunStatus)) return null;
  if (typeof run.createdAt !== 'number' || typeof run.updatedAt !== 'number') return null;
  if (!run.steps || typeof run.steps !== 'object') return null;
  const steps: Record<string, WorkflowStepRun> = {};
  for (const [name, value] of Object.entries(run.steps as Record<string, unknown>)) {
    const state = value as Partial<WorkflowStepRun> | null;
    if (!state || typeof state !== 'object') return null;
    if (!STEP_STATUSES.includes(state.status as WorkflowStepStatus)) return null;
    if (typeof state.attempts !== 'number' || !Number.isInteger(state.attempts) || state.attempts < 0) return null;
    if (state.dueAt !== null && typeof state.dueAt !== 'number') return null;
    steps[name] = { status: state.status as WorkflowStepStatus, attempts: state.attempts, dueAt: state.dueAt ?? null };
    if (Object.hasOwn(state, 'output') && state.output !== undefined) steps[name].output = state.output;
  }
  return {
    id: run.id,
    workflow: run.workflow,
    status: run.status as WorkflowRunStatus,
    steps,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
}
