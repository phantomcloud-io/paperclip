#!/usr/bin/env bash
# One-time setup: IAM role for GitHub Actions to deploy Paperclip via SSM SendCommand.
#
# Prerequisites:
#   - AWS CLI credentials with IAM admin (or equivalent)
#   - GitHub OIDC provider for token.actions.githubusercontent.com (already present in this account)
#
# Usage:
#   ./setup-github-actions-ssm-deploy.sh
#
# After running, add the printed role ARN to GitHub repo secrets as AWS_DEPLOY_ROLE_ARN.

set -euo pipefail

REGION="${AWS_REGION:-us-east-1}"
ACCOUNT_ID="${AWS_ACCOUNT_ID:-$(aws sts get-caller-identity --query Account --output text)}"
ROLE_NAME="${PAPERCLIP_GHA_DEPLOY_ROLE:-paperclip-github-actions-deploy}"
INSTANCE_ID="${PAPERCLIP_INSTANCE_ID:-i-0084b5e08bf294cf5}"
GITHUB_REPO="${GITHUB_REPO:-PhantomOrganization/paperclip}"
OIDC_PROVIDER_ARN="arn:aws:iam::${ACCOUNT_ID}:oidc-provider/token.actions.githubusercontent.com"
POLICY_NAME="${ROLE_NAME}-policy"
TRUST_FILE="$(mktemp)"
POLICY_FILE="$(mktemp)"
trap 'rm -f "$TRUST_FILE" "$POLICY_FILE"' EXIT

cat >"$TRUST_FILE" <<EOF
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": { "Federated": "${OIDC_PROVIDER_ARN}" },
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

cat >"$POLICY_FILE" <<EOF
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "SendDeployCommand",
      "Effect": "Allow",
      "Action": [
        "ssm:SendCommand"
      ],
      "Resource": [
        "arn:aws:ec2:${REGION}:${ACCOUNT_ID}:instance/${INSTANCE_ID}",
        "arn:aws:ssm:${REGION}::document/AWS-RunShellScript"
      ]
    },
    {
      "Sid": "ReadCommandOutput",
      "Effect": "Allow",
      "Action": [
        "ssm:GetCommandInvocation",
        "ssm:ListCommandInvocations",
        "ssm:ListCommands"
      ],
      "Resource": "*"
    },
    {
      "Sid": "WaitForSsmOnline",
      "Effect": "Allow",
      "Action": [
        "ssm:DescribeInstanceInformation"
      ],
      "Resource": "*"
    }
  ]
}
EOF

echo "Creating/updating IAM role ${ROLE_NAME} for repo ${GITHUB_REPO} ..."
if aws iam get-role --role-name "$ROLE_NAME" >/dev/null 2>&1; then
  aws iam update-assume-role-policy \
    --role-name "$ROLE_NAME" \
    --policy-document "file://${TRUST_FILE}"
  echo "  Updated trust policy"
else
  aws iam create-role \
    --role-name "$ROLE_NAME" \
    --assume-role-policy-document "file://${TRUST_FILE}" \
    --description "GitHub Actions SSM deploy for Paperclip production host" \
    --output text >/dev/null
  echo "  Created role"
fi

POLICY_ARN="arn:aws:iam::${ACCOUNT_ID}:policy/${POLICY_NAME}"
if aws iam get-policy --policy-arn "$POLICY_ARN" >/dev/null 2>&1; then
  VERSION="$(aws iam create-policy-version \
    --policy-arn "$POLICY_ARN" \
    --policy-document "file://${POLICY_FILE}" \
    --set-as-default \
    --query 'PolicyVersion.VersionId' \
    --output text)"
  echo "  Updated inline policy ${POLICY_NAME} (${VERSION})"
  # Prune old versions (keep default + one prior)
  aws iam list-policy-versions --policy-arn "$POLICY_ARN" \
    --query 'Versions[?IsDefaultVersion==`false`].VersionId' \
    --output text | tr '\t' '\n' | tail -n +2 | while read -r old; do
      [[ -n "$old" ]] && aws iam delete-policy-version --policy-arn "$POLICY_ARN" --version-id "$old" || true
    done
else
  POLICY_ARN="$(aws iam create-policy \
    --policy-name "$POLICY_NAME" \
    --policy-document "file://${POLICY_FILE}" \
    --query 'Policy.Arn' \
    --output text)"
  echo "  Created policy ${POLICY_ARN}"
fi

aws iam attach-role-policy \
  --role-name "$ROLE_NAME" \
  --policy-arn "$POLICY_ARN" 2>/dev/null || true

ROLE_ARN="arn:aws:iam::${ACCOUNT_ID}:role/${ROLE_NAME}"
echo
echo "Done."
echo
echo "Add to GitHub → Settings → Secrets and variables → Actions:"
echo "  AWS_DEPLOY_ROLE_ARN = ${ROLE_ARN}"
echo
echo "Add repository variable (optional, defaults shown in workflow):"
echo "  PAPERCLIP_DEPLOY_INSTANCE_ID = ${INSTANCE_ID}"
echo
echo "Remove obsolete SSH deploy secrets if no longer needed:"
echo "  PAPERCLIP_DEPLOY_HOST, PAPERCLIP_DEPLOY_USER, PAPERCLIP_DEPLOY_SSH_KEY"
