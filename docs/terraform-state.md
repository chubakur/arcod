# Terraform state for the AWS plan

`arcod terraform` writes the plan, not the state store. An AWS environment
gets a `backend.tf` that points at S3 with a DynamoDB lock table, because a
state file that lives on one laptop cannot be shared by a pipeline. Yandex
plans keep local state for now.

## One-time bootstrap

Both objects outlive any single plan, so they are created once per account and
are not part of `arcod terraform`'s output.

```bash
# The state bucket: versioned, encrypted, private.
aws s3api create-bucket --bucket arcod-tfstate --region eu-west-1
aws s3api put-bucket-versioning --bucket arcod-tfstate \
  --versioning-configuration Status=Enabled
aws s3api put-bucket-encryption --bucket arcod-tfstate \
  --server-side-encryption-configuration \
  '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'

# The lock table: one string attribute, pay per request.
aws dynamodb create-table --table-name arcod-tfstate-lock \
  --attribute-definitions AttributeName=LockID,AttributeType=S \
  --key-schema AttributeName=LockID,KeyType=HASH \
  --billing-mode PAY_PER_REQUEST
```

## Every init

The bucket name is per installation, so it is not committed: `backend.tf`
carries the key, the region, the lock table and encryption, and the bucket
arrives on the command line.

```bash
terraform init -backend-config="bucket=arcod-tfstate"
terraform plan
```

CI runs `terraform init -backend=false`: it validates the HCL but never reads
or writes state, so the job needs no credentials. The state bucket and the lock
table are named here and never created by a plan.

## Credentials

The bootstrap commands and `terraform apply` use the operator's AWS profile.
Nothing in the emitted plan holds a key: passwords and secrets are
`sensitive` variables, and the backend is configured at init time.
