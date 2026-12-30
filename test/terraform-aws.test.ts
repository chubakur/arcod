import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { terraformFiles } from '../src/emit/terraform.ts';

// The second cloud target. AWS and Yandex are two views of one topology: the
// same module, one bind set, two plans. HCL is checked structurally here — the
// real `terraform validate` belongs to the CI job, which needs no credentials.

function spec(deploy: string): string {
  return [
    'module shop @0.1.0 {}',
    'use capability arcod.std.sql @1',
    'use capability arcod.std.kv @1',
    'use capability arcod.std.blob @1',
    'type Item = { id: uuid, name: string }',
    'service Shop : http {',
    '  uses db: sql(ttl: 1h)',
    '  uses store: kv',
    '  uses files: blob',
    '  contract { public op get(id: uuid) -> Item { route: "GET /v1/i/:id" } }',
    '}',
    'environment prod {',
    '  bind db -> postgres(version: "16")',
    '  bind store -> redis()',
    '  bind files -> s3()',
    '  ' + deploy,
    '}',
  ].join('\n');
}

const AWS = 'deploy aws(region: "eu-west-1", service: "shop")';
const YANDEX = 'deploy yandex(region: "ru-central1", folder: "f", service: "shop")';

function plan(deploy: string) {
  const files = terraformFiles(parse(spec(deploy), 'main.arc'), { environment: 'prod' });
  const byPath = (path: string) => files.find((file) => file.path === path)!.content;
  return { files, main: byPath('main.tf'), variables: byPath('variables.tf'), tfvars: byPath('terraform.tfvars.example') };
}

function bracesBalanced(text: string): boolean {
  let depth = 0;
  for (const char of text) {
    if (char === '{') depth += 1;
    if (char === '}') depth -= 1;
    if (depth < 0) return false;
  }
  return depth === 0;
}

test('aws is a deploy target, not an error: provider and region only', () => {
  const { files, main, variables, tfvars } = plan(AWS);
  assert.deepEqual(files.map((file) => file.path), ['main.tf', 'variables.tf', 'backend.tf', 'terraform.tfvars.example']);
  assert.ok(bracesBalanced(main), 'every brace is closed');
  assert.match(main, /required_providers \{[\s\S]*?aws = \{\n      source  = "hashicorp\/aws"/);
  assert.match(main, /provider "aws" \{\n  region = var\.region\n\}/);
  assert.doesNotMatch(main, /yandex/, 'an aws plan never carries a yandex resource');
  assert.match(variables, /variable "region" \{[\s\S]*?default     = "eu-west-1"/);
  assert.match(tfvars, /region = "eu-west-1"/);
  assert.doesNotMatch(variables, /folder_id/, 'a folder is a yandex input');
});

test('the aws network is a VPC, two zoned subnets and one security group', () => {
  const { main } = plan(AWS);
  assert.match(main, /resource "aws_vpc" "main" \{\n  cidr_block           = "10\.10\.0\.0\/16"/);
  assert.match(main, /resource "aws_subnet" "a" \{[\s\S]*?availability_zone = "eu-west-1a"/);
  assert.match(main, /resource "aws_subnet" "b" \{[\s\S]*?availability_zone = "eu-west-1b"/);
  assert.match(main, /resource "aws_security_group" "main" \{[\s\S]*?vpc_id      = aws_vpc\.main\.id/);
  // Two subnets are two CIDRs inside the VPC, never the same one twice.
  const cidrs = [...main.matchAll(/cidr_block\s+= "([^"]+)"/g)].map((match) => match[1]);
  assert.equal(new Set(cidrs).size, cidrs.length, 'each subnet has its own block');
  assert.match(main, /output "vpc_id" \{\n  value = aws_vpc\.main\.id\n\}/);
  assert.match(main, /output "subnet_a_id" \{/);
  assert.match(main, /output "subnet_b_id" \{/);
  assert.match(main, /output "security_group_id" \{\n  value = aws_security_group\.main\.id\n\}/);
});

test('every reference in an aws plan names a block or a declared input', () => {
  const { main, variables } = plan(AWS);
  const declaredResources = new Set([...main.matchAll(/^resource "([^"]+)" "([^"]+)"/gm)].map((match) => match[1] + '.' + match[2]));
  const referenced = [...main.matchAll(/\b(aws_[a-z0-9_]+\.[a-z0-9_]+)/g)].map((match) => match[1]);
  const missing = [...new Set(referenced)].filter((name) => !declaredResources.has(name));
  assert.deepEqual(missing, [], 'no output names a resource the plan does not declare');
  const declaredVariables = new Set([...variables.matchAll(/variable "([a-z0-9_]+)"/g)].map((match) => match[1]));
  const inputs = [...new Set([...main.matchAll(/var\.([a-z0-9_]+)/g)].map((match) => match[1]))];
  assert.deepEqual(inputs.filter((name) => !declaredVariables.has(name)), [], 'no undeclared input');
});

test('a zone written as the region is not suffixed twice', () => {
  const { main } = plan('deploy aws(region: "eu-west-1a", service: "shop")');
  assert.match(main, /availability_zone = "eu-west-1a"/);
  assert.match(main, /availability_zone = "eu-west-1b"/);
  assert.doesNotMatch(main, /eu-west-1aa/);
});

test('aws provisions every managed bind of the fixture', () => {
  const { main } = plan(AWS);
  assert.match(main, /resource "aws_db_instance" "db" \{[\s\S]*?engine                 = "postgres"/);
  assert.match(main, /resource "aws_elasticache_cluster" "kv" \{/);
  assert.match(main, /resource "aws_s3_bucket" "objects" \{/);
  assert.doesNotMatch(main, /# No managed equivalent rendered for:/);
  const diags = check(parse(spec(AWS), 'main.arc'));
  assert.deepEqual(diags.filter((item) => item.severity === 'error'), []);
  assert.deepEqual(diags.filter((item) => item.code === 'W046'), []);
});

test('ElastiCache is a redis cluster in both subnets with its endpoint exported', () => {
  const { main } = plan(AWS);
  assert.match(main, /resource "aws_elasticache_subnet_group" "kv" \{[\s\S]*?subnet_ids = \[aws_subnet\.a\.id, aws_subnet\.b\.id\]/);
  assert.match(main, /engine             = "redis"/);
  assert.match(main, /node_type          = "cache\.t3\.micro"/);
  assert.match(main, /output "kv_host" \{\n  value = aws_elasticache_cluster\.kv\.cache_nodes\[0\]\.address\n\}/);
  assert.match(main, /output "kv_port" \{\n  value = aws_elasticache_cluster\.kv\.port\n\}/);
});

test('the aws bucket is private, versioned, encrypted, and its name is exported', () => {
  const { main } = plan(AWS);
  assert.match(main, /resource "aws_s3_bucket" "objects" \{\n  bucket = "shop-objects"/);
  assert.match(main, /resource "aws_s3_bucket_versioning" "objects" \{[\s\S]*?status = "Enabled"/);
  assert.match(main, /apply_server_side_encryption_by_default \{\n      sse_algorithm = "AES256"/);
  assert.match(main, /resource "aws_s3_bucket_public_access_block" "objects" \{[\s\S]*?block_public_acls       = true[\s\S]*?restrict_public_buckets = true/);
  assert.match(main, /output "bucket" \{\n  value = aws_s3_bucket\.objects\.bucket\n\}/);
});

test('a provider aws cannot provision is still named (mariadb)', () => {
  const mariadb = spec(AWS).replace('bind db -> postgres(version: "16")', 'bind db -> mariadb(version: "10.11")');
  const files = terraformFiles(parse(mariadb, 'main.arc'), { environment: 'prod' });
  const main = files.find((file) => file.path === 'main.tf')!.content;
  assert.match(main, /# No managed equivalent rendered for: mariadb/);
  assert.doesNotMatch(main, /aws_db_instance/);
  const diags = check(parse(mariadb, 'main.arc'));
  const w046 = diags.filter((item) => item.code === 'W046');
  assert.equal(w046.length, 1, JSON.stringify(diags.map((item) => item.code)));
  assert.match(w046[0].message, /deploy aws provisions no mariadb resource/);
});

test('RDS sits in both subnets, takes a variable password and exports its endpoint', () => {
  const { main, variables, tfvars } = plan(AWS);
  assert.match(main, /resource "aws_db_subnet_group" "db" \{[\s\S]*?subnet_ids = \[aws_subnet\.a\.id, aws_subnet\.b\.id\]/);
  assert.match(main, /resource "aws_security_group" "db" \{[\s\S]*?security_groups = \[aws_security_group\.main\.id\]/);
  assert.match(main, /password               = var\.db_password/);
  assert.doesNotMatch(main, /password\s*=\s*"/, 'no literal password lands in the plan');
  assert.match(main, /output "db_host" \{\n  value = aws_db_instance\.db\.address\n\}/);
  assert.match(main, /output "db_port" \{\n  value = aws_db_instance\.db\.port\n\}/);
  assert.match(variables, /variable "db_password" \{\n  type      = string\n  sensitive = true/);
  assert.match(tfvars, /# db_password = "\.\.\."/);
});

test('a mysql dialect renders its own RDS instance and endpoint', () => {
  const mysql = spec(AWS).replace('bind db -> postgres(version: "16")', 'bind db -> mysql(version: "8.0")');
  const files = terraformFiles(parse(mysql, 'main.arc'), { environment: 'prod' });
  const main = files.find((file) => file.path === 'main.tf')!.content;
  assert.match(main, /resource "aws_db_instance" "db_mysql" \{[\s\S]*?engine                 = "mysql"/);
  assert.match(main, /output "db_mysql_host" \{\n  value = aws_db_instance\.db_mysql\.address\n\}/);
  assert.doesNotMatch(main, /aws_db_instance.db\.address/);
});

test('W044 names the exported outputs on aws instead of the yandex Secret', () => {
  const withHost = spec(AWS).replace('bind db -> postgres(version: "16")', 'bind db -> postgres(host: "pg", port: 5432)');
  const diags = check(parse(withHost, 'main.arc'));
  const w044 = diags.filter((item) => item.code === 'W044');
  assert.equal(w044.length, 1, JSON.stringify(diags.map((item) => item.code)));
  assert.match(w044[0].hint ?? '', /cloud environment reads the exported outputs/);
  assert.doesNotMatch(w044[0].hint ?? '', /endpoints Secret/);
});

test('aws writes an S3 backend with a DynamoDB lock and no bucket literal', () => {
  const { files, main } = plan(AWS);
  const backend = files.find((file) => file.path === 'backend.tf')!.content;
  assert.match(backend, /backend "s3" \{/);
  assert.match(backend, /key            = "shop\/prod\/terraform\.tfstate"/);
  assert.match(backend, /region         = "eu-west-1"/);
  assert.match(backend, /dynamodb_table = "arcod-tfstate-lock"/);
  assert.match(backend, /encrypt        = true/);
  assert.doesNotMatch(backend, /^\s*bucket\s*=/m, 'the bucket is supplied by -backend-config');
  assert.doesNotMatch(backend, /access_key|secret_key/, 'no credential in the backend');
  assert.doesNotMatch(main, /backend "s3"/, 'the backend is its own file');
});

test('a yandex plan keeps local state: no backend file is invented', () => {
  const { files } = plan(YANDEX);
  assert.deepEqual(files.map((file) => file.path), ['main.tf', 'variables.tf', 'terraform.tfvars.example']);
});

test('one topology renders both clouds; yandex keeps its managed resources', () => {
  const yandex = plan(YANDEX);
  assert.match(yandex.main, /resource "yandex_mdb_postgresql_cluster" "db"/);
  assert.match(yandex.main, /resource "yandex_mdb_redis_cluster" "kv"/);
  assert.match(yandex.main, /resource "yandex_storage_bucket" "objects"/);
  assert.match(yandex.main, /provider "yandex" /);
  const aws = plan(AWS);
  assert.match(aws.main, /provider "aws" /);
  assert.doesNotMatch(aws.main, /yandex/);
  // The image contract does not depend on the cloud.
  assert.match(yandex.main, /output "image" /);
  assert.match(aws.main, /output "image" /);
});

// The plan CI validates is an example, not a fixture: examples/orders carries
// the topology twice, so a change that breaks the aws half (a bind the plan
// drops, a missing backend) is red in the test suite before the CI job runs
// terraform validate.
test('examples/orders renders both clouds from one file', async () => {
  const source = await readFile(new URL('../examples/orders/main.arc', import.meta.url), 'utf8');
  const mod = parse(source, 'examples/orders/main.arc');
  assert.deepEqual(mod.environments.map((env) => env.name), ['dev', 'prod', 'prod_aws']);
  const aws = terraformFiles(mod, { environment: 'prod_aws' });
  assert.deepEqual(aws.map((file) => file.path), ['main.tf', 'variables.tf', 'backend.tf', 'terraform.tfvars.example']);
  const main = aws.find((file) => file.path === 'main.tf')!.content;
  assert.match(main, /resource "aws_db_instance" "db"/);
  assert.match(main, /engine_version\s*= "16"/);
  assert.match(main, /resource "aws_elasticache_cluster" "kv"/);
  assert.match(main, /output "db_host" \{\n  value = aws_db_instance\.db\.address/);
  assert.match(main, /output "kv_host" \{\n  value = aws_elasticache_cluster\.kv\.cache_nodes\[0\]\.address/);
  const tfvars = aws.find((file) => file.path === 'terraform.tfvars.example')!.content;
  assert.match(tfvars, /region = "eu-west-1"/);
  const yandex = terraformFiles(mod, { environment: 'prod' });
  assert.doesNotMatch(yandex.find((file) => file.path === 'main.tf')!.content, /aws_db_instance/);
  assert.equal(yandex.filter((file) => file.path === 'backend.tf').length, 0);
});

test('RDS engine versions default to 16 for postgres and 8.0 for mysql', () => {
  for (const [bind, version] of [['postgres()', '16'], ['mysql()', '8.0']] as const) {
    const source = spec(AWS).replace('bind db -> postgres(version: "16")', 'bind db -> ' + bind);
    const main = terraformFiles(parse(source, 'main.arc'), { environment: 'prod' })
      .find((file) => file.path === 'main.tf')!.content;
    assert.match(main, new RegExp('engine_version\\s*=\\s*"' + version.replace('.', '\\.') + '"'), bind);
  }
});
