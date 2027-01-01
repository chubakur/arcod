import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ModuleNode, ServiceNode } from './ast.ts';
import { check } from './check.ts';
import { resolveUsedModules } from './used-modules.ts';
import { buildPrompts, promptManifest, promptPath, prunePromptFiles } from './prompts.ts';
import { implBodyKeyFor, runImpl } from './impl.ts';
import {
  buildExample,
  goBodiesFor,
  goBodyKeysFor,
  hasImplBodies,
  implBodiesFor,
  implDuplicatesFor,
  implFlatFor,
  implIgnoredDirs,
  implIgnoredFiles,
  implLibFor,
  implModulesFor,
  pythonBodiesFor,
} from './build.ts';
import { runExamples, type ExampleResult, type RuleResult } from './test.ts';

// A thrown value may be anything, not just an Error: keep make's report in
// words instead of crashing on String.prototype access.
export function pipelineErrorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// The test step reports every failing example or rule on one line; a rule
// failure without its own detail still names the rule.
export function failedCheckText(item: ExampleResult | RuleResult): string {
  return 'example' in item
    ? item.example + ': ' + item.error
    : item.rule + ': ' + (item.detail ?? 'failed');
}

export interface PipelineOptions {
  model?: string;
  endpoint?: string;
  force?: boolean;
  skipImpl?: boolean;
  noTest?: boolean;
  reference?: boolean;
  dialect?: 'mysql' | 'postgres';
  port?: number;
  allowRemote?: boolean;
  budget?: number;
}

export interface PipelineStep {
  name: string;
  ok: boolean;
  detail: string;
  ms: number;
  error?: string;
  skipped?: boolean;
}

export interface PipelineResult {
  steps: PipelineStep[];
  ok: boolean;
  dir: string;
  buildDir: string | null;
}

// One command for the whole loop: check -> prompts -> bodies -> build -> test.
// Every step is the same function the standalone command uses, so the pipeline
// can never drift from them.
export async function runPipeline(
  mod: ModuleNode,
  dir: string,
  options: PipelineOptions = {},
): Promise<PipelineResult> {
  const steps: PipelineStep[] = [];
  const buildDir: string | null = join(dir, '.arcod', 'build');

  const step = async (name: string, run: () => Promise<{ detail: string; ok?: boolean; skipped?: boolean; error?: string }>) => {
    const started = Date.now();
    try {
      const result = await run();
      steps.push({ name, ok: result.ok !== false, detail: result.detail, skipped: result.skipped, error: result.error, ms: Date.now() - started });
      return steps[steps.length - 1];
    } catch (error) {
      const message = pipelineErrorText(error);
      steps.push({ name, ok: false, detail: message, error: message, ms: Date.now() - started });
      return steps[steps.length - 1];
    }
  };

  // The check step must see the same evidence `arcod check` sees, or make can
  // call a project clean while the standalone command reports A105/A106 (a body
  // in the wrong language) or misses W050/W052 entirely.
  const bodyServices = mod.services.filter((svc) => !svc.external).map((svc) => svc.name);
  const diags = check(mod, {
    environment: undefined,
    impl: await implBodiesFor(dir, bodyServices),
    implPython: await pythonBodiesFor(dir, bodyServices),
    implGo: await goBodyKeysFor(dir, bodyServices),
    implGoBodies: await goBodiesFor(dir, bodyServices),
    implScanned: true,
    implIgnored: await implIgnoredFiles(dir, bodyServices),
    implIgnoredDirs: await implIgnoredDirs(dir, bodyServices),
    implDuplicates: await implDuplicatesFor(dir, bodyServices),
    implFlat: await implFlatFor(dir, bodyServices),
    implLib: await implLibFor(dir),
    implModules: await implModulesFor(dir),
    usedModules: resolveUsedModules(dir, mod.uses),
  });
  const errors = diags.filter((item) => item.severity === 'error');
  const failedCheck = await step('check', async () => {
    if (errors.length > 0) {
      return { detail: errors.length + ' error(s)', ok: false, error: errors.map((item) => item.code + ' ' + item.message).join('; ') };
    }
    return { detail: '0 error(s), ' + diags.length + ' warning(s)' };
  });
  if (!failedCheck.ok) return { steps, ok: false, dir, buildDir };

  // A foreign service has no bodies to write: only our own services count.
  // A saga job has no body at all (check skips it for the same reason), so make
  // must not ask the model to write one to an operation that cannot carry it.
  const ops = mod.services
    .filter((svc) => !svc.external)
    .flatMap((svc) =>
      svc.contract
        .filter((op) => !op.clauses.some((clause) => clause.kind === 'saga'))
        .map((op) => ({ service: svc, name: op.name })),
    );
  // The body the build reads is not always a flat impl/<op>.mjs: a multi-service
  // module keeps impl/<service>/<op>.mjs, python uses .py and go .go. Counting
  // only flat *.mjs made make ask the model to rewrite bodies that already
  // exist (B153 fixed the same question for `arcod test`/`arcod run`).
  const implBodies = await implBodiesFor(dir, bodyServices);
  const pythonBodies = await pythonBodiesFor(dir, bodyServices);
  const goBodies = await goBodyKeysFor(dir, bodyServices);
  const hasBody = ({ service, name }: { service: ServiceNode; name: string }): boolean => {
    const language = service.language ?? 'node';
    if (language === 'go') return goBodies.has(service.name + '/' + name) || goBodies.has(name);
    if (language === 'python') return implBodyKeyFor(pythonBodies, service.name, name) !== null;
    return implBodyKeyFor(implBodies, service.name, name) !== null;
  };
  const missing = ops.filter((op) => !hasBody(op));
  const present = ops.length - missing.length;
  const bodiesReady = ops.length > 0 && missing.length === 0;

  // Prompts exist to produce bodies. When every operation already has one and
  // the caller did not ask for regeneration, there is nothing to ask the model.
  if (bodiesReady && !options.force) {
    steps.push({
      name: 'prompts',
      ok: true,
      detail: 'skipped · ' + present + '/' + ops.length + ' bodies already in impl/',
      skipped: true,
      ms: 0,
    });
  } else {
  const set = buildPrompts(mod, { budget: options.budget });
  const promptStep = await step('prompts', async () => {
    const promptDir = join(buildDir!, 'prompts');
    await mkdir(promptDir, { recursive: true });
    await prunePromptFiles(promptDir, set.tasks.map((task) => promptPath(set, task)));
    for (const task of set.tasks) {
      const path = join(promptDir, promptPath(set, task));
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, task.prompt, 'utf8');
    }
    const manifest = promptManifest(set);
    await writeFile(join(buildDir!, 'prompts.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    // The build writes the same file inside the folder; keep it in step with
    // this run instead of leaving the previous build's task list.
    await writeFile(join(promptDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    const tokens = set.tasks.map((task) => task.tokens).join('/');
    if (set.unresolved.length > 0) {
      return { detail: set.unresolved.join('; '), ok: false, error: 'cannot derive a procedure for: ' + set.unresolved.join(', ') };
    }
    return { detail: set.tasks.length + ' prompt(s) · ' + tokens + ' tokens' };
  });
  if (!promptStep.ok) return { steps, ok: false, dir, buildDir };
  }

  const implStep = await step('impl', async () => {
    if (options.skipImpl) return { detail: 'skipped (--skip-impl)', skipped: true };
    if (!options.force && missing.length === 0 && present > 0) {
      return { detail: present + '/' + ops.length + ' bodies already in impl/ (use --force to regenerate)', skipped: true };
    }
    // A language impl cannot write (go) throws by name; a make run reports it
    // as a failed step instead of crashing the pipeline.
    let applied: Awaited<ReturnType<typeof runImpl>>;
    try {
      applied = await runImpl(mod, dir, {
        endpoint: options.endpoint,
        model: options.model,
        allowRemote: options.allowRemote,
        cache: true,
      });
    } catch (error) {
      return { detail: 'refused', ok: false, error: pipelineErrorText(error) };
    }
    const { results } = applied;
    const failed = results.filter((item) => !item.ok);
    if (failed.length > 0) {
      return { detail: failed.length + ' failed', ok: false, error: failed.map((item) => item.id + ': ' + item.error).join('; ') };
    }
    const cached = results.filter((item) => item.cached).length;
    return {
      detail: results.length + '/' + ops.length + ' bodies · ' + applied.options.model + (cached > 0 ? ' · ' + cached + ' cached' : ''),
    };
  });
  if (!implStep.ok) return { steps, ok: false, dir, buildDir };

  const hasBodies = await hasImplBodies(dir, bodyServices);
  const built = await step('build', async () => {
    const result = await buildExample(mod, dir, {
      port: options.port,
      reference: options.reference === true,
      implDir: options.reference || !hasBodies ? null : undefined,
      dialect: options.dialect,
    });
    const mode = result.impl.length > 0 ? 'impl' : result.reference ? 'reference' : 'scaffold';
    return { detail: mode + ' · ' + result.files.length + ' files' };
  });
  if (!built.ok) return { steps, ok: false, dir, buildDir };

  const testStep = await step('test', async () => {
    if (options.noTest) return { detail: 'skipped (--no-test)', skipped: true };
    const report = await runExamples(mod, buildDir!);
    const all = [...report.examples, ...report.rules];
    if (all.length === 0) return { detail: 'nothing to check (no examples or rules)', skipped: true };
    const failed = all.filter((item) => !item.ok);
    const detail = all.length - failed.length + ' passed' + (failed.length > 0 ? ', ' + failed.length + ' failed' : '');
    if (failed.length > 0) {
      return { detail, ok: false, error: failed.map(failedCheckText).join('; ') };
    }
    return { detail };
  });

  return { steps, ok: steps.every((item) => item.ok), dir, buildDir };
}

export function formatPipeline(result: PipelineResult, label: string): string {
  const lines = ['arcod make: ' + label];
  for (const step of result.steps) {
    const status = step.skipped ? 'skip' : step.ok ? 'ok' : 'fail';
    lines.push('  ' + step.name.padEnd(8) + status.padEnd(5) + step.detail);
    if (step.error && !step.ok) lines.push('           ' + step.error);
  }
  const ms = result.steps.reduce((total, item) => total + item.ms, 0);
  lines.push(result.ok ? 'done in ' + ms + ' ms' : 'stopped in ' + ms + ' ms');
  return lines.join('\n');
}
