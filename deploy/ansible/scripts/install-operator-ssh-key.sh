#!/usr/bin/env bash
# Install an operator SSH public key on the Paperclip EC2 host via SSM.
# Usage:
#   ./scripts/install-operator-ssh-key.sh [instance-id] [public-key-file]
set -euo pipefail

INSTANCE_ID="${1:-i-0084b5e08bf294cf5}"
PUBKEY_FILE="${2:-$HOME/.ssh/phantom.pub}"
REGION="${AWS_REGION:-us-east-1}"

if [[ ! -f "$PUBKEY_FILE" ]]; then
  echo "Public key not found: $PUBKEY_FILE" >&2
  exit 1
fi

PUBKEY="$(tr -d '\r\n' < "$PUBKEY_FILE")"
if [[ -z "$PUBKEY" ]]; then
  echo "Public key file is empty: $PUBKEY_FILE" >&2
  exit 1
fi

# Encode the key line (with trailing newline) as base64 so the remote script
# never needs shell variables or fragile quoting.
REMOTE_SCRIPT="$(python3 - <<'PY' "$PUBKEY"
import base64, json, sys

pubkey = sys.argv[1]
payload = base64.b64encode((pubkey + "\n").encode("utf-8")).decode("ascii")
fingerprint = pubkey.split()[1][:32]

commands = [
    "install -d -m 700 -o ubuntu -g ubuntu /home/ubuntu/.ssh",
    "touch /home/ubuntu/.ssh/authorized_keys",
    "chown ubuntu:ubuntu /home/ubuntu/.ssh/authorized_keys",
    "chmod 600 /home/ubuntu/.ssh/authorized_keys",
    "rm -f /home/ubuntu/.ssh/authorized_keysn",
    # Only append if this key material is not already present.
    f"grep -q {fingerprint!r} /home/ubuntu/.ssh/authorized_keys "
    f"|| echo {payload} | base64 -d >> /home/ubuntu/.ssh/authorized_keys",
    "chown ubuntu:ubuntu /home/ubuntu/.ssh/authorized_keys",
    "chmod 600 /home/ubuntu/.ssh/authorized_keys",
]
print(json.dumps({"commands": commands}))
PY
)"

echo "Waiting for SSM Online on $INSTANCE_ID..."
for _ in $(seq 1 30); do
  STATUS="$(aws ssm describe-instance-information \
    --region "$REGION" \
    --filters "Key=InstanceIds,Values=$INSTANCE_ID" \
    --query 'InstanceInformationList[0].PingStatus' \
    --output text)"
  echo "  ping=$STATUS"
  [[ "$STATUS" == "Online" ]] && break
  sleep 5
done
if [[ "$STATUS" != "Online" ]]; then
  echo "SSM agent is not Online" >&2
  exit 1
fi

CMD_ID="$(aws ssm send-command \
  --region "$REGION" \
  --instance-ids "$INSTANCE_ID" \
  --document-name AWS-RunShellScript \
  --comment "Install Paperclip operator SSH public key" \
  --parameters "$REMOTE_SCRIPT" \
  --query 'Command.CommandId' \
  --output text)"

echo "CommandId=$CMD_ID"
if ! aws ssm wait command-executed \
  --region "$REGION" \
  --command-id "$CMD_ID" \
  --instance-id "$INSTANCE_ID"; then
  aws ssm get-command-invocation \
    --region "$REGION" \
    --command-id "$CMD_ID" \
    --instance-id "$INSTANCE_ID" \
    --query '{Status:Status,Stdout:StandardOutputContent,Stderr:StandardErrorContent}' \
    --output json
  exit 1
fi

aws ssm get-command-invocation \
  --region "$REGION" \
  --command-id "$CMD_ID" \
  --instance-id "$INSTANCE_ID" \
  --query '{Status:Status,Stdout:StandardOutputContent,Stderr:StandardErrorContent}' \
  --output json

echo "Key installed. Test with:"
echo "  ssh -i ~/.ssh/phantom -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new ubuntu@34.233.37.103 'echo SSH_OK'"
