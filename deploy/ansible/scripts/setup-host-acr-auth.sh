#!/usr/bin/env bash
# Store ACR pull credentials on the Paperclip EC2 host for deploy-remote.sh.
#
# Usage:
#   ./setup-host-acr-auth.sh [user@host]
#
# Reads ACR_USERNAME and ACR_PASSWORD from the environment, or prompts.
# Default registry: phantomagent.azurecr.io

set -euo pipefail

TARGET="${1:-ubuntu@34.233.37.103}"
SSH_KEY="${PAPERCLIP_SSH_KEY:-$HOME/.ssh/phantom}"
REGISTRY="${ACR_REGISTRY:-phantomagent.azurecr.io}"
OUT="/opt/paperclip/acr.env"

if [[ -z "${ACR_USERNAME:-}" ]]; then
  read -r -p "ACR username [development]: " ACR_USERNAME
  ACR_USERNAME="${ACR_USERNAME:-development}"
fi
if [[ -z "${ACR_PASSWORD:-}" ]]; then
  read -r -s -p "ACR password: " ACR_PASSWORD
  echo
fi

ssh -i "$SSH_KEY" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new "$TARGET" "sudo bash -s" <<EOF
set -euo pipefail
install -d -m 700 /opt/paperclip
cat > /opt/paperclip/acr.env <<'ENVEOF'
ACR_REGISTRY=${REGISTRY}
ACR_USERNAME=${ACR_USERNAME}
ACR_PASSWORD=${ACR_PASSWORD}
ENVEOF
chmod 600 /opt/paperclip/acr.env
echo "Wrote /opt/paperclip/acr.env"
docker login ${REGISTRY} -u '${ACR_USERNAME}' --password-stdin <<< '${ACR_PASSWORD}'
echo "Docker login OK"
EOF

echo "Done. Host can pull from ${REGISTRY}."
