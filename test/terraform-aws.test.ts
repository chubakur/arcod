import { test } from 'node:test';
import assert from 'node:assert/strict';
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
  assert.deepEqual(files.map((file) => file.path), ['main.tf', 'variables.tf', 'terraform.tfvars.example']);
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

test('aws renders RDS for a sql bind and names what it still cannot provision', () => {
  const { main } = plan(AWS);
  assert.match(main, /resource "aws_db_instance" "db" \{[\s\S]*?engine                 = "postgres"/);
  assert.doesNotMatch(main, /# No managed equivalent rendered for: postgres/);
  assert.match(main, /# No managed equivalent rendered for: redis, s3/);
  assert.doesNotMatch(main, /aws_elasticache|aws_s3_bucket/);
  const diags = check(parse(spec(AWS), 'main.arc'));
  const w046 = diags.filter((item) => item.code === 'W046');
  assert.equal(w046.length, 2, JSON.stringify(diags.map((item) => item.code + ' ' + item.message)));
  assert.match(w046[0].message, /deploy aws provisions no (redis|s3) resource/);
  assert.match(w046[0].hint ?? '', /does not render this provider yet/);
  assert.deepEqual(diags.filter((item) => item.severity === 'error'), []);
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
