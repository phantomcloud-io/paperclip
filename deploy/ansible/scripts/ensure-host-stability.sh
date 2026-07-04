#!/usr/bin/env bash
# One-shot host hardening for Paperclip production EC2.
# Run locally with AWS/SSH access when the instance is reachable.
#
#   ./ensure-host-stability.sh [instance-id-or-host]
#
# Applies:
#   - 8 GB swap (if missing)
#   - vm.swappiness=10
#   - Cancels stuck SSM deploy commands
#   - Restarts SSM agent
#
# Instance resize to t4g.large must be done separately in AWS console/CLI.

set -euo pipefail

TARGET="${1:-ubuntu@34.233.37.103}"
REGION="${AWS_REGION:-us-east-1}"
INSTANCE_ID="${PAPERCLIP_INSTANCE_ID:-i-0084b5e08bf294cf5}"
SSH_KEY="${PAPERCLIP_SSH_KEY:-$HOME/.ssh/phantom}"
SWAP_MB="${PAPERCLIP_SWAP_SIZE_MB:-8192}"

SSH=(ssh -i "$SSH_KEY" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=20)

echo "==> Cancelling stuck SSM commands on ${INSTANCE_ID}"
STALE="$(aws ssm list-command-invocations \
  --region "$REGION" \
  --instance-id "$INSTANCE_ID" \
  --details false \
  --query "CommandInvocations[?Status=='Pending' || Status=='InProgress'].CommandId" \
  --output text 2>/dev/null || true)"
for id in $STALE; do
  echo "  cancel $id"
  aws ssm cancel-command --region "$REGION" --command-id "$id" || true
done

echo "==> Applying swap + SSM restart on ${TARGET}"
"${SSH[@]}" "$TARGET" "sudo bash -s" <<EOF
set -euo pipefail
if ! swapon --show | grep -q '/swapfile'; then
  if [ ! -f /swapfile ]; then
    echo "Creating ${SWAP_MB}MB swap file..."
    fallocate -l ${SWAP_MB}M /swapfile
    chmod 600 /swapfile
    mkswap /swapfile
  fi
  swapon /swapfile
  grep -q '/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  echo "Swap enabled:"
  swapon --show
else
  echo "Swap already configured:"
  swapon --show
fi
sysctl -w vm.swappiness=10
grep -q '^vm.swappiness' /etc/sysctl.d/99-paperclip.conf 2>/dev/null || echo 'vm.swappiness=10' > /etc/sysctl.d/99-paperclip.conf
systemctl restart snap.amazon-ssm-agent.amazon-ssm-agent.service 2>/dev/null || systemctl restart amazon-ssm-agent || true
sleep 2
free -h
EOF

echo
echo "==> SSM status"
aws ssm describe-instance-information --region "$REGION" \
  --filters "Key=InstanceIds,Values=${INSTANCE_ID}" \
  --query 'InstanceInformationList[0].PingStatus' --output text

echo
echo "Optional: resize instance type for more RAM (requires stop/start):"
echo "  aws ec2 stop-instances --instance-ids ${INSTANCE_ID}"
echo "  aws ec2 modify-instance-attribute --instance-id ${INSTANCE_ID} --instance-type t4g.large"
echo "  aws ec2 start-instances --instance-ids ${INSTANCE_ID}"
