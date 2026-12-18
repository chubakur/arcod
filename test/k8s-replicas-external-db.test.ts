// B391: stateless services on an external (managed or shared provider) SQL
// database can run more than one replica. The app Deployment scales with
// --replicas, migrations stay in one pre-deploy Job, replicas get
// ARCod_MIGRATE=0, and a single-instance provider workload stays at 1.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { helmChart, k8sManifests, type EmittedFile } from '../src/emit/k8s.ts';

const source = [
  'module shop @0.1.0 {',
  '}',
  'use capability arcod.std.sql @1',
  'service Store : http {',
  '  uses db: sql',
  '  contract {',
  '    public op list() -> string {',
  '      route: "GET /api/items"',
  '    }',
  '  }',
  '}',
  'environment dev {',
  '  bind db -> postgres()',
  '  deploy docker',
  '}',
  'environment prod {',
  '  bind db -> postgres(host: "pg", port: 5432)',
  '  deploy yandex(region: "ru-central1", folder: "f", service: "shop")',
  '}',
].join('\n');

function need(files: EmittedFile[], path: string): string {
  const file = files.find((item) => item.path === path);
  assert.ok(file, 'missing emitted file: ' + path);
  return file.content;
}

test('k8s: >1 replica on a managed external database, migrations stay in the Job', async () => {
  const mod = await parse(source, 'shop.arc');
  const files = k8sManifests(mod, { environment: 'prod', image: 'acme/shop:1', replicas: 3 });
  const app = need(files, 'service.yaml');
  assert.match(app, /replicas: 3/);
  assert.match(app, /- name: ARCod_MIGRATE\n\s+value: "0"/);
  assert.equal(files.some((file) => /^pg/.test(file.path)), false, 'the managed database is not deployed as a workload');
  const job = need(files, 'migrate-job.yaml');
  assert.match(job, /kind: Job/);
  assert.match(job, /name: service-migrate/);
  assert.match(job, /command: \["node","index.mjs","migrate"\]/);
});

test('helm: --replicas sets values.yaml replicaCount and the template reads it', async () => {
  const mod = await parse(source, 'shop.arc');
  const files = helmChart(mod, { environment: 'prod', image: 'acme/shop:1', replicas: 3 });
  assert.match(need(files, 'values.yaml'), /^replicaCount: 3$/m);
  assert.match(need(files, 'templates/service.yaml'), /replicas: \{\{ \.Values\.replicaCount \}\}/);
  assert.match(need(files, 'templates/service.yaml'), /- name: ARCod_MIGRATE\n\s+value: "0"/);
  assert.match(need(files, 'templates/migrate-job.yaml'), /helm\.sh\/hook: pre-install,pre-upgrade/);
  assert.equal(/replicaCount/.test(need(files, 'templates/migrate-job.yaml')), false, 'the Job is one run, not a scaled workload');
  const defaults = helmChart(mod, { environment: 'prod', image: 'acme/shop:1' });
  assert.match(need(defaults, 'values.yaml'), /^replicaCount: 1$/m);
});

test('k8s: a single-instance database provider stays at one replica while the app scales', async () => {
  const mod = await parse(source, 'shop.arc');
  const files = k8sManifests(mod, { environment: 'dev', image: 'acme/shop:1', replicas: 2 });
  assert.match(need(files, 'service.yaml'), /replicas: 2/);
  const postgres = need(files, 'postgres.yaml');
  assert.match(postgres, /replicas: 1/);
  assert.match(postgres, /strategy:\n\s+type: Recreate/);
  assert.ok(need(files, 'postgres-data.yaml').includes('kind: PersistentVolumeClaim'));
});
