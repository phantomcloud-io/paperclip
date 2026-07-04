#!/usr/bin/env bash
# Run on the Paperclip EC2 host to pull production and rebuild containers.
# Invoked by GitHub Actions (.github/workflows/deploy-production.yml) or manually:
#   sudo bash /opt/paperclip/src/deploy/hosted/deploy-remote.sh
set -euo pipefail

INSTALL_DIR="${PAPERCLIP_INSTALL_DIR:-/opt/paperclip/src}"
ENV_FILE="${PAPERCLIP_ENV_FILE:-/opt/paperclip/paperclip.env}"
DEPLOY_USER="${PAPERCLIP_DEPLOY_USER:-ubuntu}"
GIT_KEY="${PAPERCLIP_GIT_SSH_KEY:-/home/${DEPLOY_USER}/.ssh/github_phantom}"
BRANCH="${PAPERCLIP_DEPLOY_BRANCH:-production}"
COMPOSE_FILE="docker/docker-compose.yml"
HEALTH_URL="${PAPERCLIP_HEALTH_URL:-http://127.0.0.1:3100/api/health}"
PUBLIC_HEALTH_URL="${PAPERCLIP_PUBLIC_HEALTH_URL:-https://paperclip.phantomagent.io/api/health}"
DEPLOY_LOCK="${PAPERCLIP_DEPLOY_LOCK:-/var/lock/paperclip-deploy.lock}"

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Run as root (sudo)." >&2
  exit 1
fi

if [[ ! -f "$ENV_FILE" ]]; then
  echo "Missing env file: $ENV_FILE" >&2
  exit 1
fi

if [[ ! -f "$GIT_KEY" ]]; then
  echo "Missing git SSH key: $GIT_KEY" >&2
  exit 1
fi

exec 9>"$DEPLOY_LOCK"
if ! flock -n 9; then
  echo "Another deploy is already running (lock: $DEPLOY_LOCK)." >&2
  exit 1
fi

export GIT_SSH_COMMAND="ssh -i ${GIT_KEY} -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"
export DOCKER_BUILDKIT=1
export COMPOSE_DOCKER_CLI_BUILD=1
export NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=2048}"

echo "==> Fetching ${BRANCH} in ${INSTALL_DIR}"
cd "$INSTALL_DIR"
sudo -u "$DEPLOY_USER" --preserve-env=GIT_SSH_COMMAND \
  git fetch origin "$BRANCH"
sudo -u "$DEPLOY_USER" --preserve-env=GIT_SSH_COMMAND \
  git checkout -B "$BRANCH" "origin/${BRANCH}"
sudo -u "$DEPLOY_USER" git log -1 --oneline

echo "==> Building and starting compose (${COMPOSE_FILE})"
set -a
# shellcheck disable=SC1090
source "$ENV_FILE"
set +a
export BETTER_AUTH_SECRET

# Stop app container during build to free RAM on small instances (keep Postgres up).
docker compose -f "$COMPOSE_FILE" stop paperclip 2>/dev/null || true

echo "==> docker compose build paperclip"
docker compose -f "$COMPOSE_FILE" build paperclip

echo "==> docker compose up -d"
docker compose -f "$COMPOSE_FILE" up -d

echo "==> Waiting for health"
ok=0
for _ in $(seq 1 60); do
  if curl -sf "$HEALTH_URL" >/dev/null; then
    ok=1
    break
  fi
  sleep 2
done

if [[ "$ok" -ne 1 ]]; then
  echo "Local health check failed: $HEALTH_URL" >&2
  docker compose -f "$COMPOSE_FILE" ps
  docker compose -f "$COMPOSE_FILE" logs --tail 80 paperclip || true
  exit 1
fi

echo "Local health OK:"
curl -sS "$HEALTH_URL"
echo

if curl -sf "$PUBLIC_HEALTH_URL" >/dev/null; then
  echo "Public health OK: $PUBLIC_HEALTH_URL"
  curl -sS "$PUBLIC_HEALTH_URL"
  echo
else
  echo "Warning: public health check failed (${PUBLIC_HEALTH_URL}); local is healthy."
fi

echo "==> Deploy complete"
