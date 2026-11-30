# Terraform for AWS

`arcod terraform` has two cloud targets. Yandex Cloud is described in the
README; this guide is the AWS half of the same topology. The plan is generated
from the environment's binds, never hand-edited, and carries no credential.

```bash
arcod terraform <dir> --env prod --out .arcod/tf-aws
cd .arcod/tf-aws
terraform init -backend-config="bucket=<your-state-bucket>"
terraform validate
```

## What a bind becomes

- `bind db -> postgres(...)` — `aws_db_instance.db` (engine `postgres`,
  version from the bind or 16), an `aws_db_subnet_group` over both subnets, and
  a security group that admits only the service group on 5432. Outputs
  `db_host`/`db_port` come from the instance's `address`/`port`.
- `bind db -> mysql(...)` — the same shape with label `db_mysql`, engine
  `mysql` on 3306, outputs `db_mysql_host`/`db_mysql_port`.
- `bind store -> redis(...)` — `aws_elasticache_cluster.kv` (one node,
  `cache.t3.micro`, version from the bind or 7.1) with a subnet group and a
  group scoped to the service security group; outputs `kv_host` (from
  `cache_nodes[0].address`) and `kv_port`.
- `bind files -> s3(...)` — a private bucket with versioning, AES256
  server-side encryption and all four public-access blocks; output `bucket`.
  Credentials are not invented: the service reads its own key pair from the
  environment (an IAM user or task role), which is outside this plan.

Every plan also carries the VPC (`aws_vpc`), two subnets in two availability
zones derived from `region` (`eu-west-1` → `eu-west-1a`/`eu-west-1b`), one
security group for service traffic, and outputs `vpc_id`, `subnet_a_id`,
`subnet_b_id`, `security_group_id`, plus one `image` output per internal
service.

## What it does not render

- `mariadb` — no RDS engine is picked for it yet; `check` reports W046 and the
  plan names the bind in a comment instead of wiring it to nothing.
- Kubernetes manifests for an AWS environment are still the yandex-shaped
  emitter; use `arcod k8s` for the cluster objects and the terraform outputs
  above for the addresses.
- No image is pushed and no apply runs: the plan is a file.

## State

An AWS environment also gets `backend.tf` — S3 with a DynamoDB lock, the
bucket passed at init time. [terraform-state.md](terraform-state.md) is the
one-time bootstrap.

## Trying it without credentials

`examples/orders` carries the same topology twice: `prod` deploys to Yandex
Cloud, `prod_aws` to AWS. The AWS half is the module the CI job emits
(`--env prod_aws`) and validates, so the example and the checked plan cannot
drift apart:

```arc
environment prod_aws {
  bind store -> postgres(version: "16")
  bind uuid -> local
  bind events -> redis
  deploy aws(region: "eu-west-1", service: "orders")
}
```

The emitted directory is four files: `main.tf`, `variables.tf`, `backend.tf`
and `terraform.tfvars.example`. Copy the last one to `terraform.tfvars`, fill
`db_password`, and run the one-time bootstrap from
[terraform-state.md](terraform-state.md). The job runs
`terraform init -backend=false` and `terraform validate`, so the HCL schema is
proven without an account: no credentials, no state, no apply.
