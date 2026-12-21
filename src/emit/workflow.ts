// Node runtime for workflow declarations (B395, slice 3a).
//
// The pure state machine lives in src/workflow.ts and the store driver in
// src/workflow-store.ts; the generated service is standalone, so this module
// emits the same rules as JavaScript next to the service handlers. Only
// trigger kinds the runtime can keep are scheduled here: cron rides the
// existing job scheduler, after/at arm one-shot timers with a persisted
// marker, and every running run is re-driven from the store on boot and on a
// sweep after a crash.
import type { Expr, ServiceNode, TriggerNode, WorkflowNode } from '../ast.ts';

const UNITS_MS: Record<string, number> = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 };

function typeName(type: { kind: string; name?: string } | null): string | null {
  return type && type.kind === 'named' && typeof type.name === 'string' ? type.name : null;
}

function triggerInfo(trigger: TriggerNode | null): { kind: string; cron?: string; delayMs?: number; atMs?: number; job?: string; topic?: string } {
  if (!trigger) return { kind: 'none' };
  if (trigger.kind === 'cron') {
    const first = trigger.args[0];
    if (first && first.value.kind === 'literal' && typeof first.value.value === 'string') {
      return { kind: 'cron', cron: first.value.value };
    }
    return { kind: 'cron' };
  }
  if (trigger.kind === 'after') {
    const only = trigger.args[0];
    const value: Expr | undefined = only ? only.value : undefined;
    if (value && value.kind === 'duration') {
      const ms = value.value * (UNITS_MS[String(value.unit).toLowerCase()] ?? 0);
      if (ms > 0) return { kind: 'after', delayMs: ms };
    }
    if (value && value.kind === 'ident') return { kind: 'after-job', job: value.name };
    if (value && value.kind === 'member') {
      const property = value.property;
      return { kind: 'after-job', job: property };
    }
    return { kind: 'after' };
  }
  if (trigger.kind === 'at') {
    const only = trigger.args[0];
    if (only && only.value.kind === 'literal' && typeof only.value.value === 'string') {
      const atMs = Date.parse(only.value.value);
      if (Number.isFinite(atMs)) return { kind: 'at', atMs };
    }
    return { kind: 'at' };
  }
  if (trigger.kind === 'event') {
    const only = trigger.args[0];
    if (only && only.value.kind === 'literal' && typeof only.value.value === 'string') {
      return { kind: 'event', topic: only.value.value };
    }
    return { kind: 'event' };
  }
  return { kind: trigger.kind };
}

export function workflowsForService(workflows: WorkflowNode[], svc: ServiceNode): WorkflowNode[] {
  return workflows.filter((wf) =>
    wf.steps.some((step) => {
      if (!step.call) return false;
      const at = step.call.indexOf('.');
      return at < 0 || step.call.slice(0, at) === svc.name;
    }));
}

function workflowDescriptor(wf: WorkflowNode): string {
  const trigger = triggerInfo(wf.trigger);
  const steps = wf.steps.map((step) => ({
    name: step.name,
    call: step.call,
    needs: step.needs,
    retry: step.retry ?? 0,
    onFail: step.onFail,
    params: step.params.map((param) => ({ name: param.name, type: typeName(param.type) })),
    returns: step.returns ? typeName(step.returns) : null,
  }));
  return JSON.stringify({ name: wf.name, trigger, steps });
}

// The handler bodies this service owns, keyed by operation name. A workflow
// calls the same impl functions the HTTP boundary calls, through makeIo.
function ownOpEntries(svc: ServiceNode, implOps: string[]): string[] {
  return implOps
    .filter((name) => svc.contract.some((op) => op.kind === 'op' && op.name === name))
    .map((name) => '  ' + JSON.stringify(name) + ': impl' + name.charAt(0).toUpperCase() + name.slice(1) + ',');
}

export function workflowSource(svc: ServiceNode, workflows: WorkflowNode[], implOps: string[]): string {
  if (workflows.length === 0) return '';
  const table = workflows.map((wf) => '  ' + workflowDescriptor(wf) + ',').join('\n');
  const ops = ownOpEntries(svc, implOps);
  return String.raw`
// ---------- workflow runtime ----------
// A workflow is a DAG of steps; the run record lives in the service store
// under workflow:run:<id> and every transition is saved before and after the
// step's side effect, so a restart resumes instead of starting over.

const WORKFLOWS = [
` + table + String.raw`
];
const WORKFLOW_OPS = {
` + ops.join('\n') + String.raw`
};
const WORKFLOW_RUN_PREFIX = 'workflow:run:';
const WORKFLOW_OWNER = ` + JSON.stringify(svc.name) + String.raw`;
const WORKFLOW_MANUAL_PREFIX = '/v1/workflows/';
const WORKFLOW_RETRY_BASE_MS = 250;
const WORKFLOW_RETRY_MAX_MS = 30000;
const WORKFLOW_TIMER_MAX_MS = 2147483647;
const workflowActive = new Set();
const workflowWake = new Map();
let workflowSweeping = false;
let workflowTimer = null;
let workflowStopped = false;

// A failed attempt waits before the next one: the same 250 ms doubling the
// queue uses, capped at 30 s. The delay goes into the step's persisted dueAt,
// so a restart still knows when the retry is due.
function wfRetryDelay(attempt) {
  const exponent = Math.min(20, Math.max(0, Math.trunc(attempt) - 1));
  return Math.min(WORKFLOW_RETRY_MAX_MS, WORKFLOW_RETRY_BASE_MS * 2 ** exponent);
}

function wfStep(wf, name) {
  return wf.steps.find((item) => item.name === name) || null;
}

function wfEncode(run) {
  return JSON.stringify({ v: 1, run });
}

function wfDecode(text) {
  try {
    const parsed = JSON.parse(String(text));
    if (!parsed || parsed.v !== 1 || !parsed.run) return null;
    const run = parsed.run;
    if (typeof run.id !== 'string' || typeof run.workflow !== 'string' || typeof run.status !== 'string') return null;
    if (!run.steps || typeof run.steps !== 'object') return null;
    return run;
  } catch (error) {
    return null;
  }
}

function wfCreate(wf, id, now) {
  const steps = {};
  for (const step of wf.steps) steps[step.name] = { status: 'pending', attempts: 0, dueAt: null };
  return { id, workflow: wf.name, status: 'running', steps, createdAt: now, updatedAt: now };
}

function wfReady(wf, run, now) {
  if (run.status !== 'running') return [];
  const ready = [];
  for (const step of wf.steps) {
    const state = run.steps[step.name];
    if (!state || state.status !== 'pending') continue;
    if (state.dueAt !== null && state.dueAt > now) continue;
    if (!step.needs.every((need) => run.steps[need] && run.steps[need].status === 'succeeded')) continue;
    ready.push(step.name);
  }
  return ready;
}

function wfAllowed(step) {
  return 1 + Math.max(0, step.retry || 0);
}

function wfBegin(run, name, now) {
  const state = run.steps[name];
  if (!state || state.status !== 'pending') return false;
  state.status = 'running';
  state.attempts += 1;
  state.dueAt = null;
  run.updatedAt = now;
  return true;
}

function wfSettle(wf, run, now) {
  let changed = true;
  while (changed) {
    changed = false;
    for (const step of wf.steps) {
      const state = run.steps[step.name];
      if (!state || state.status !== 'pending') continue;
      const blocked = step.needs.some((need) => {
        const needState = run.steps[need];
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
    if (states.some((state) => state.status === 'failed' && !wfContinues(wf, run, state))) {
      run.status = 'failed';
    } else if (!states.some((state) => state.status === 'pending' || state.status === 'running')) {
      run.status = states.some((state) => state.status === 'failed') ? 'failed' : 'succeeded';
    }
  }
  run.updatedAt = now;
}

function wfContinues(wf, run, state) {
  for (const name of Object.keys(run.steps)) {
    if (run.steps[name] !== state) continue;
    const step = wfStep(wf, name);
    return Boolean(step && step.onFail === 'continue');
  }
  return false;
}

function wfFinish(wf, run, name, ok, now, output) {
  const step = wfStep(wf, name);
  const state = run.steps[name];
  if (!step || !state || state.status !== 'running') return;
  if (ok) {
    state.status = 'succeeded';
    if (output !== undefined) state.output = output;
  } else if (state.attempts < wfAllowed(step)) {
    state.status = 'pending';
    state.dueAt = now + wfRetryDelay(state.attempts);
    delete state.output;
  } else if (step.onFail === 'skip') {
    state.status = 'skipped';
    delete state.output;
  } else {
    state.status = 'failed';
  }
  run.updatedAt = now;
  wfSettle(wf, run, now);
}

function wfInputFor(wf, step, run) {
  const input = {};
  for (const param of step.params || []) {
    if (!param.type) continue;
    for (const need of step.needs || []) {
      const producer = wfStep(wf, need);
      const state = run.steps[need];
      if (!producer || !state || state.status !== 'succeeded') continue;
      if (producer.returns !== param.type) continue;
      if (state.output !== undefined) input[param.name] = state.output;
      break;
    }
  }
  return input;
}

async function wfInvokeStep(step, input) {
  const call = String(step.call || '');
  const io = makeIo({ headers: {}, signal: null, messageId: null });
  let out;
  const dot = call.indexOf('.');
  if (dot >= 0) {
    const service = call.slice(0, dot);
    const op = call.slice(dot + 1);
    if (service === WORKFLOW_OWNER) {
      const fn = WORKFLOW_OPS[op];
      if (!fn) throw new Error('workflow: no implementation for ' + call);
      out = await fn(input, io);
    } else {
      out = await remoteCall(service, op, input);
    }
  } else {
    const fn = WORKFLOW_OPS[call];
    if (!fn) throw new Error('workflow: no implementation for ' + call);
    out = await fn(input, io);
  }
  if (out && out.error) throw new Error('workflow step returned ' + String(out.error));
  if (out && typeof out === 'object' && Object.hasOwn(out, 'result')) return out.result;
  return out;
}

async function wfSave(run) {
  await store.set(WORKFLOW_RUN_PREFIX + run.id, wfEncode(run));
}

async function wfNotify(wf, run) {
  if (run.status === 'running') return;
  const marker = 'workflow:notified:' + run.id;
  if (await store.get(marker)) return;
  if (typeof store.outboxAppend === 'function') {
    const payload = JSON.stringify({
      runId: run.id,
      workflow: run.workflow,
      status: run.status,
      steps: Object.fromEntries(Object.entries(run.steps).map(([name, state]) => [name, state.status])),
      updatedAt: run.updatedAt,
    });
    await store.outboxAppend('workflow.run:' + run.id + ':' + run.status, 'workflow.' + wf.name + '.' + run.status, payload);
  }
  await store.set(marker, String(run.updatedAt));
}

async function wfDrive(wf, run) {
  workflowActive.add(run.id);
  workflowWake.delete(run.id);
  try {
    await wfSave(run);
    while (run.status === 'running') {
      const ready = wfReady(wf, run, Date.now());
      if (ready.length === 0) break;
      let progressed = false;
      for (const name of ready) {
        if (run.status !== 'running') break;
        const step = wfStep(wf, name);
        if (!step || !wfBegin(run, name, Date.now())) continue;
        progressed = true;
        await wfSave(run);
        let ok = false;
        let output;
        try {
          output = await wfInvokeStep(step, wfInputFor(wf, step, run));
          ok = true;
        } catch (error) {
          console.error('[arcod] workflow ' + wf.name + ' step ' + name + ' failed: ' + (error && error.message ? error.message : String(error)));
        }
        wfFinish(wf, run, name, ok, Date.now(), output);
        await wfSave(run);
      }
      if (!progressed) break;
    }
    if (run.status !== 'running') await wfNotify(wf, run);
    return run;
  } finally {
    workflowActive.delete(run.id);
    wfTrack(run);
    wfReschedule();
  }
}

async function wfStart(name) {
  const wf = WORKFLOWS.find((item) => item.name === name);
  if (!wf) {
    console.error('[arcod] workflow trigger names unknown workflow ' + name);
    return null;
  }
  const run = wfCreate(wf, randomUUID(), Date.now());
  return await wfDrive(wf, run);
}

async function wfRecover(wf, run) {
  let changed = false;
  const now = Date.now();
  for (const step of wf.steps) {
    const state = run.steps[step.name];
    if (!state || state.status !== 'running') continue;
    state.status = 'pending';
    state.attempts = Math.max(0, state.attempts - 1);
    state.dueAt = now;
    changed = true;
  }
  if (changed) {
    run.updatedAt = now;
    await wfSave(run);
  }
  return changed;
}

// The runner does not poll: a running run waiting on a future step dueAt is
// kept in workflowWake, and one timer is armed for the earliest of them. The
// sweep runs on boot (to recover a crash) and whenever that timer fires.
function wfTrack(run) {
  if (!run || run.status !== 'running') {
    if (run) workflowWake.delete(run.id);
    return;
  }
  let next = null;
  for (const state of Object.values(run.steps || {})) {
    if (!state || state.status !== 'pending' || typeof state.dueAt !== 'number') continue;
    if (next === null || state.dueAt < next) next = state.dueAt;
  }
  if (next === null) workflowWake.delete(run.id);
  else workflowWake.set(run.id, next);
}

function wfReschedule() {
  if (workflowTimer) {
    clearTimeout(workflowTimer);
    workflowTimer = null;
  }
  if (workflowStopped) return;
  let next = null;
  for (const at of workflowWake.values()) {
    if (next === null || at < next) next = at;
  }
  if (next === null) return;
  const delay = Math.min(WORKFLOW_TIMER_MAX_MS, Math.max(0, next - Date.now()));
  workflowTimer = setTimeout(() => {
    workflowTimer = null;
    wfSweep();
  }, delay);
  if (workflowTimer && typeof workflowTimer.unref === 'function') workflowTimer.unref();
}

async function wfSweep() {
  if (workflowSweeping || workflowStopped) return;
  workflowSweeping = true;
  try {
    const rows = await store.scan(WORKFLOW_RUN_PREFIX);
    const seen = new Set();
    for (const row of rows) {
      if (!row || !String(row.key).startsWith(WORKFLOW_RUN_PREFIX)) continue;
      const run = wfDecode(row.value);
      if (!run || run.status !== 'running') continue;
      seen.add(run.id);
      if (workflowActive.has(run.id)) {
        workflowWake.delete(run.id);
        continue;
      }
      const wf = WORKFLOWS.find((item) => item.name === run.workflow);
      if (!wf) continue;
      await wfRecover(wf, run);
      const now = Date.now();
      const due = Object.values(run.steps).some((state) => state.status === 'pending' && (state.dueAt === null || state.dueAt <= now));
      if (!due) {
        wfTrack(run);
        continue;
      }
      await wfDrive(wf, run);
    }
    for (const id of [...workflowWake.keys()]) {
      if (!seen.has(id)) workflowWake.delete(id);
    }
  } catch (error) {
    console.error('[arcod] workflow sweep failed: ' + (error && error.message ? error.message : String(error)));
  } finally {
    workflowSweeping = false;
    wfReschedule();
  }
}

function wfArmOneShot(wf, runAt) {
  const key = 'workflow:triggered:' + wf.name;
  const delay = Math.max(0, runAt - Date.now());
  const timer = setTimeout(async () => {
    if (workflowStopped) return;
    try {
      if (await store.get(key)) return;
      await store.set(key, String(runAt));
      await wfStart(wf.name);
    } catch (error) {
      console.error('[arcod] workflow trigger ' + wf.name + ' failed: ' + (error && error.message ? error.message : String(error)));
    }
  }, delay);
  return timer;
}

async function workflowAfterJob(jobName) {
  for (const wf of WORKFLOWS) {
    const trigger = wf.trigger || { kind: 'none' };
    if (trigger.kind !== 'after-job' || trigger.job !== jobName) continue;
    try {
      await wfStart(wf.name);
    } catch (error) {
      console.error('[arcod] workflow ' + wf.name + ' after job ' + jobName + ' failed: ' + (error && error.message ? error.message : String(error)));
    }
  }
}

async function wfStartManual(name) {
  const wf = WORKFLOWS.find((item) => item.name === name);
  if (!wf || !wf.trigger || wf.trigger.kind !== 'manual') return null;
  const run = wfCreate(wf, randomUUID(), Date.now());
  await wfSave(run);
  wfDrive(wf, run).catch((error) => {
    console.error('[arcod] workflow ' + wf.name + ' manual run failed: ' + (error && error.message ? error.message : String(error)));
  });
  return run;
}

async function workflowManual(req, res, url) {
  if (String(req.method || '').toUpperCase() !== 'POST') return false;
  if (!url.pathname.startsWith(WORKFLOW_MANUAL_PREFIX)) return false;
  const rest = url.pathname.slice(WORKFLOW_MANUAL_PREFIX.length);
  const cut = rest.indexOf('/run');
  if (cut <= 0 || cut + 4 !== rest.length) return false;
  const run = await wfStartManual(rest.slice(0, cut));
  if (!run) return false;
  send(res, 202, JSON.stringify({ workflow: run.workflow, runId: run.id }), 'application/json');
  return true;
}

function startWorkflows() {
  for (const wf of WORKFLOWS) {
    const trigger = wf.trigger || { kind: 'none' };
    if (trigger.kind === 'after' && trigger.delayMs > 0) {
      wfArmOneShot(wf, Date.now() + trigger.delayMs);
    } else if (trigger.kind === 'at' && typeof trigger.atMs === 'number') {
      wfArmOneShot(wf, trigger.atMs);
    }
  }
  wfSweep();
}

function stopWorkflows() {
  workflowStopped = true;
  if (workflowTimer) {
    clearTimeout(workflowTimer);
    workflowTimer = null;
  }
  workflowWake.clear();
}
`;
}

export function workflowCronSchedules(
  workflows: WorkflowNode[],
): Array<{ name: string; handler: string; everyMs: number; cron: string | null }> {
  const out: Array<{ name: string; handler: string; everyMs: number; cron: string | null }> = [];
  for (const wf of workflows) {
    const trigger = triggerInfo(wf.trigger);
    if (trigger.kind !== 'cron' || !trigger.cron) continue;
    out.push({
      name: 'workflow:' + wf.name,
      handler: '() => wfStart(' + JSON.stringify(wf.name) + ')',
      everyMs: 0,
      cron: trigger.cron,
    });
  }
  return out;
}
