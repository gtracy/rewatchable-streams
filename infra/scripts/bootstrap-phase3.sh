#!/usr/bin/env bash
set -euo pipefail

# =============================================================================
# Phase 3 Bootstrap & CDK Cutover Script for Rewatchable Streams
#
# Prerequisites:
#   aws sso login --profile personal-admin
#
# Usage:
#   ./infra/scripts/bootstrap-phase3.sh              # Runs SSM + OIDC + cdk import + cdk deploy
#   ./infra/scripts/bootstrap-phase3.sh --skip-cdk   # Only populates SSM parameters & OIDC role
# =============================================================================

export AWS_PROFILE="${AWS_PROFILE:-personal-admin}"
export AWS_REGION="${AWS_REGION:-us-east-2}"
ACCOUNT_ID="315817266687"
OIDC_ROLE_NAME="GitHubActions-CDK-RewatchableStreams"
OIDC_POLICY_NAME="RewatchableStreamsGitHubActionsDeployPolicy"
GITHUB_REPO="gtracy/rewatchable-streams"
CDK_QUALIFIER="hnb659fds"

SKIP_CDK=false
for arg in "$@"; do
  case "$arg" in
    --skip-cdk)
      SKIP_CDK=true
      ;;
    *)
      echo "Unknown argument: $arg" >&2
      echo "Usage: $0 [--skip-cdk]" >&2
      exit 1
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INFRA_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$INFRA_DIR/.." && pwd)"
ENV_JSON_PATH="$REPO_ROOT/.env.json"

echo "==> [1/4] Verifying AWS credentials (profile: $AWS_PROFILE, region: $AWS_REGION)..."
CALLER_ACCOUNT="$(aws sts get-caller-identity --query 'Account' --output text --region "$AWS_REGION")"
if [[ "$CALLER_ACCOUNT" != "$ACCOUNT_ID" ]]; then
  echo "ERROR: Expected AWS Account $ACCOUNT_ID but active credentials belong to $CALLER_ACCOUNT" >&2
  exit 1
fi
echo "    Authenticated to account $CALLER_ACCOUNT"

# -----------------------------------------------------------------------------
# Step 2: Populate SSM Parameter Store (/rewatchables/prod/*)
# -----------------------------------------------------------------------------
echo "==> [2/4] Migrating API keys to AWS Systems Manager Parameter Store..."

TMDB_VAL="${TMDB_API_KEY:-}"
if [[ -z "$TMDB_VAL" ]]; then
  TMDB_VAL="$(aws lambda get-function-configuration \
    --function-name rewatchables-rss-polling \
    --region "$AWS_REGION" \
    --query 'Environment.Variables.TMDB_API_KEY' \
    --output text 2>/dev/null || true)"
  if [[ "$TMDB_VAL" == "None" ]]; then
    TMDB_VAL=""
  fi
fi
if [[ -z "$TMDB_VAL" && -f "$ENV_JSON_PATH" ]]; then
  TMDB_VAL="$(node -e "const env = require(process.argv[1]); process.stdout.write(env.TMDB_API_KEY || '');" "$ENV_JSON_PATH")"
fi
if [[ -z "$TMDB_VAL" ]]; then
  echo "ERROR: Unable to resolve TMDB_API_KEY from rewatchables-rss-polling Lambda, environment, or .env.json" >&2
  exit 1
fi

MOTN_VAL="${MOVIE_OF_THE_NIGHT_API_KEY:-}"
if [[ -z "$MOTN_VAL" ]]; then
  MOTN_VAL="$(aws lambda get-function-configuration \
    --function-name rewatchables-stream-fetch \
    --region "$AWS_REGION" \
    --query 'Environment.Variables.MOVIE_OF_THE_NIGHT_API_KEY' \
    --output text 2>/dev/null || true)"
  if [[ "$MOTN_VAL" == "None" ]]; then
    MOTN_VAL=""
  fi
fi
if [[ -z "$MOTN_VAL" && -f "$ENV_JSON_PATH" ]]; then
  MOTN_VAL="$(node -e "const env = require(process.argv[1]); process.stdout.write(env.MOVIE_OF_THE_NIGHT_API_KEY || '');" "$ENV_JSON_PATH")"
fi
if [[ -z "$MOTN_VAL" ]]; then
  echo "ERROR: Unable to resolve MOVIE_OF_THE_NIGHT_API_KEY from rewatchables-stream-fetch Lambda, environment, or .env.json" >&2
  exit 1
fi

aws ssm put-parameter \
  --name "/rewatchables/prod/TMDB_API_KEY" \
  --description "TMDB API Key for rewatchables-rss-polling" \
  --type "String" \
  --value "$TMDB_VAL" \
  --overwrite \
  --region "$AWS_REGION" >/dev/null
echo "    Stored /rewatchables/prod/TMDB_API_KEY"

aws ssm put-parameter \
  --name "/rewatchables/prod/MOVIE_OF_THE_NIGHT_API_KEY" \
  --description "Movie of the Night (Streaming Availability) API Key for rewatchables stream Lambdas" \
  --type "String" \
  --value "$MOTN_VAL" \
  --overwrite \
  --region "$AWS_REGION" >/dev/null
echo "    Stored /rewatchables/prod/MOVIE_OF_THE_NIGHT_API_KEY"

# -----------------------------------------------------------------------------
# Step 3: Create / Update GitHub Actions OIDC IAM Role
# -----------------------------------------------------------------------------
echo "==> [3/4] Configuring GitHub Actions OIDC IAM Role ($OIDC_ROLE_NAME)..."

TRUST_POLICY="$(cat <<EOF
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": {
        "Federated": "arn:aws:iam::${ACCOUNT_ID}:oidc-provider/token.actions.githubusercontent.com"
      },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com"
        },
        "StringLike": {
          "token.actions.githubusercontent.com:sub": "repo:${GITHUB_REPO}:*"
        }
      }
    }
  ]
}
EOF
)"

PERMISSIONS_POLICY="$(cat <<EOF
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AssumeCdkBootstrapRoles",
      "Effect": "Allow",
      "Action": "sts:AssumeRole",
      "Resource": "arn:aws:iam::${ACCOUNT_ID}:role/cdk-${CDK_QUALIFIER}-*-${ACCOUNT_ID}-*"
    },
    {
      "Sid": "ReadCdkBootstrapVersion",
      "Effect": "Allow",
      "Action": "ssm:GetParameter",
      "Resource": "arn:aws:ssm:${AWS_REGION}:${ACCOUNT_ID}:parameter/cdk-bootstrap/${CDK_QUALIFIER}/version"
    },
    {
      "Sid": "ListRewatchablesBucketForWebappSync",
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::rewatchables"
    },
    {
      "Sid": "SyncWebappAssetsInS3",
      "Effect": "Allow",
      "Action": [
        "s3:GetObject",
        "s3:PutObject",
        "s3:DeleteObject"
      ],
      "Resource": "arn:aws:s3:::rewatchables/webapp/*"
    },
    {
      "Sid": "ReadCatalogForSmokeCheck",
      "Effect": "Allow",
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::rewatchables/data_files/podcast_movie_data.json"
    },
    {
      "Sid": "InvokeBuildJsonAfterDeploy",
      "Effect": "Allow",
      "Action": "lambda:InvokeFunction",
      "Resource": "arn:aws:lambda:${AWS_REGION}:${ACCOUNT_ID}:function:rewatchables-build-JSON"
    }
  ]
}
EOF
)"

if aws iam get-role --role-name "$OIDC_ROLE_NAME" >/dev/null 2>&1; then
  aws iam update-assume-role-policy \
    --role-name "$OIDC_ROLE_NAME" \
    --policy-document "$TRUST_POLICY"
  echo "    Updated trust policy on existing role $OIDC_ROLE_NAME"
else
  aws iam create-role \
    --role-name "$OIDC_ROLE_NAME" \
    --description "GitHub Actions OIDC deploy role for ${GITHUB_REPO} CDK and S3 webapp deployments" \
    --assume-role-policy-document "$TRUST_POLICY" >/dev/null
  echo "    Created role $OIDC_ROLE_NAME"
fi

aws iam put-role-policy \
  --role-name "$OIDC_ROLE_NAME" \
  --policy-name "$OIDC_POLICY_NAME" \
  --policy-document "$PERMISSIONS_POLICY"
echo "    Attached inline permissions policy $OIDC_POLICY_NAME"

# -----------------------------------------------------------------------------
# Step 4: Two-Step CDK Import & Deploy Cutover
# -----------------------------------------------------------------------------
if [[ "$SKIP_CDK" == "true" ]]; then
  echo "==> [4/4] Skipping CDK import/deploy (--skip-cdk passed)."
  echo ""
  echo "To run the two-step CDK cutover manually:"
  echo "  1. cd \"$INFRA_DIR\""
  echo "  2. npx cdk import RewatchableStreamsStack -c importMode=true --resource-mapping import-mapping.json --force"
  echo "  3. npx cdk deploy RewatchableStreamsStack --require-approval never"
  exit 0
fi

echo "==> [4/4] Executing two-step CDK cutover in $INFRA_DIR..."
cd "$INFRA_DIR"

echo "    Step 4a: Importing existing live resources (cdk import -c importMode=true)..."
npx cdk import RewatchableStreamsStack \
  -c importMode=true \
  --resource-mapping import-mapping.json \
  --force

echo "    Step 4b: Removing legacy manual DynamoDB EventSourceMappings before CDK creates managed ones..."
for ESM_UUID in 67999e96-1dc5-41a1-b532-f4378029a88e 4082e5bd-4ae3-4bec-b0ff-d235997d4a6e; do
  if aws lambda get-event-source-mapping --uuid "$ESM_UUID" --region "$AWS_REGION" >/dev/null 2>&1; then
    aws lambda delete-event-source-mapping --uuid "$ESM_UUID" --region "$AWS_REGION" >/dev/null
    echo "    Deleted legacy EventSourceMapping $ESM_UUID"
  fi
done

echo "    Step 4c: Deploying full CDK stack (least-privilege IAM, esbuild bundles, triggers, CSP)..."
npx cdk deploy RewatchableStreamsStack --require-approval never

echo "==> Phase 3 migration complete!"
