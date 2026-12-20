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

// Apply a finished attempt. A failure retries while attempts remain (the next
// attempt is due at once); after that onFail decides: skip marks the step
// skipped, continue leaves it failed for its branch while independent steps
// keep running, and stop (or no policy) fails the whole run.
export function finishWorkflowStep(
  wf: WorkflowNode,
  run: WorkflowRun,
  name: string,
  ok: boolean,
  now: number,
): void {
  const step = workflowStep(wf, name);
  const state = run.steps[name];
  if (!step || !state || state.status !== 'running') return;
  if (ok) {
    state.status = 'succeeded';
  } else if (state.attempts < allowedAttempts(step)) {
    state.status = 'pending';
    state.dueAt = now;
  } else if (step.onFail === 'skip') {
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
