// Branches of the deploy manifest that the image-contract tests leave out:
// provider lookup, the default-tag and repository fallbacks, a pinned image
// without a registry or tag, non-literal args, and the workflow/trigger data
// (named args, unknown units, optional step returns, no trigger).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { deployManifest, deployNames, deployProvider, formatDeploy, imageContract, literalMap } from '../src/deploy.ts';

function spec(envBody: string): ReturnType<typeof parse> {
  return parse([
    'module m @0.1.0 {}',
    'service Board : http { contract { public op ok() -> string { route: "GET /v1/ok" } } }',
    'environment dev { ' + envBody + ' }',
  ].join('\n'), 'm.arc');
}

test('deployNames lists every provider sorted and deployProvider drops prototype members', () => {
  assert.deepEqual(deployNames(), ['aws', 'docker', 'helm', 'kubernetes', 'yandex']);
  assert.equal(deployProvider('docker')!.artifacts, 'compose');
  assert.equal(deployProvider('toString'), null);
  assert.equal(deployProvider('constructor'), null);
  assert.equal(deployProvider('nope'), null);
});

test('literalMap keeps literal values as strings and marks any other expression', () => {
  const mod = spec('deploy docker(n: 3, flag: true, no: null, who: Release.name, dur: 30s)');
  const args = literalMap(mod.environments[0]!.deploy!.args);
  assert.deepEqual(args, { n: '3', flag: 'true', no: 'null', who: '<expr>', dur: '<expr>' });
});

test('an explicit image splits registry, repository and default latest tag', () => {
  const cases: Array<[string, string, string, string]> = [
    ['board', '', 'board', 'latest'],
    ['team/board', '', 'team/board', 'latest'],
    ['board:7', '', 'board', '7'],
    ['team/board:7', '', 'team/board', '7'],
  ];
  for (const [image, registry, repository, tag] of cases) {
    const mod = spec('deploy docker(image: "' + image + '")');
    const contract = imageContract(mod, mod.environments[0]!, 'Board');
    assert.deepEqual(contract, { registry, repository, tag, image }, image);
  }
});

test('imageContract falls back to the default tag, repository and registry independently', () => {
  const tagOnly = spec('deploy docker(tag: "rc.1")');
  assert.equal(imageContract(tagOnly, tagOnly.environments[0]!, 'Board').image, 'arcod/m-Board:rc.1');

  const repoOnly = spec('deploy docker(repository: "team/board")');
  assert.equal(imageContract(repoOnly, repoOnly.environments[0]!, 'Board').image, 'team/board:0.1.0');

  const registryOnly = spec('deploy docker(registry: "cr.example")');
  const withRegistry = imageContract(registryOnly, registryOnly.environments[0]!, 'Board');
  assert.equal(withRegistry.image, 'cr.example/arcod/m-Board:0.1.0');
  assert.equal(withRegistry.repository, 'arcod/m-Board');

  const pinned = spec('deploy docker(tag: Release.tag)');
  assert.equal(imageContract(pinned, pinned.environments[0]!, 'Board').tag, '-expr-');
});

test('imageContract without a deploy target still derives the default tag and image', () => {
  const bare = spec('');
  assert.equal(bare.environments[0]!.deploy, null);
  assert.deepEqual(imageContract(bare, bare.environments[0]!, 'Board'), {
    registry: '',
    repository: 'arcod/m-Board',
    tag: '0.1.0',
    image: 'arcod/m-Board:0.1.0',
  });
});

test('deployManifest refuses an environment without deploy and an unknown provider', () => {
  const bare = spec('');
  assert.throws(() => deployManifest(bare, bare.environments[0]!), /declares no deploy target/);
  const unknown = spec('deploy nope');
  assert.throws(() => deployManifest(unknown, unknown.environments[0]!), /unknown deploy provider nope/);
});

test('formatDeploy with no args has no trailing separator', () => {
  const mod = spec('deploy docker');
  assert.equal(formatDeploy(mod, mod.environments[0]!), 'dev: docker — local docker compose on this machine');
});

test('deployManifest carries workflow triggers, named args, unknown units and optional returns', () => {
  const source = `module wf @0.1.0 {}
service Ping : http { contract { public op ok() -> string { route: "GET /v1/ok" } } }
workflow Manual {
  trigger manual
  step a() -> string? { call: Ping.ok }
}
workflow Bare {
  step a() { call: Ping.ok }
}
workflow Clock {
  trigger at(time: "2026-01-02T03:04:05Z")
  step a() -> string { call: Ping.ok }
}
workflow After {
  trigger after 2w
  step a() -> string { call: Ping.ok }
}
workflow Named {
  trigger at(Noon)
  step a() -> string { call: Ping.ok }
}
environment dev { deploy docker }
`;
  const mod = parse(source, 'wf.arc');
  const manifest = deployManifest(mod, mod.environments[0]!) as {
    workflows: Array<{
      name: string;
      trigger: { kind: string; at: string | null; afterSeconds: number | null; args: Array<{ name: string | null; value: string }> } | null;
      steps: Array<{ name: string; returns: string | null }>;
    }>;
  };
  const byName = new Map(manifest.workflows.map((item) => [item.name, item]));

  assert.deepEqual(byName.get('Manual')!.trigger, { kind: 'manual', at: null, afterSeconds: null, args: [] });
  assert.equal(byName.get('Manual')!.steps[0]!.returns, null, 'optional return is not a named type');
  assert.equal(byName.get('Bare')!.trigger, null);
  assert.equal(byName.get('Bare')!.steps[0]!.returns, null);

  const clock = byName.get('Clock')!.trigger!;
  assert.equal(clock.at, '2026-01-02T03:04:05Z');
  assert.deepEqual(clock.args, [{ name: 'time', value: '2026-01-02T03:04:05Z' }]);
  assert.equal(byName.get('Clock')!.steps[0]!.returns, 'string');

  const after = byName.get('After')!.trigger!;
  assert.equal(after.afterSeconds, 2, 'an unknown duration unit falls back to seconds');
  assert.equal(after.args[0]!.value, '2w');

  const named = byName.get('Named')!.trigger!;
  assert.equal(named.at, null, 'a non-literal instant is not published');
  assert.deepEqual(named.args, [{ name: null, value: 'Noon' }]);
});
