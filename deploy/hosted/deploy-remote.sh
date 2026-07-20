#!/usr/bin/env bash
# Run on the Paperclip EC2 host to deploy production.
#
# Preferred (ACR): set PAPERCLIP_IMAGE then pull + up — no on-host build.
#   PAPERCLIP_IMAGE=phantomagent.azurecr.io/paperclip:<sha> sudo -E bash deploy/hosted/deploy-remote.sh
#
# Legacy fallback: omit PAPERCLIP_IMAGE to build on the host (not recommended).
#
# Invoked by GitHub Actions (.github/workflows/deploy-production.yml) or manually.
set -euo pipefail

INSTALL_DIR="${PAPERCLIP_INSTALL_DIR:-/opt/paperclip/src}"
ENV_FILE="${PAPERCLIP_ENV_FILE:-/opt/paperclip/paperclip.env}"
ACR_ENV_FILE="${PAPERCLIP_ACR_ENV_FILE:-/opt/paperclip/acr.env}"
DEPLOY_USER="${PAPERCLIP_DEPLOY_USER:-ubuntu}"
GIT_KEY="${PAPERCLIP_GIT_SSH_KEY:-/home/${DEPLOY_USER}/.ssh/github_phantom}"
BRANCH="${PAPERCLIP_DEPLOY_BRANCH:-main}"
COMPOSE_FILE="${PAPERCLIP_COMPOSE_FILE:-docker/docker-compose.hosted.yml}"
LEGACY_COMPOSE_FILE="docker/docker-compose.yml"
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

exec 9>"$DEPLOY_LOCK"
if ! flock -n 9; then
  echo "Another deploy is already running (lock: $DEPLOY_LOCK)." >&2
  exit 1
fi

export GIT_SSH_COMMAND="ssh -i ${GIT_KEY} -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"

if [[ "${PAPERCLIP_SKIP_GIT:-}" == "1" ]]; then
  echo "==> Skipping git fetch (PAPERCLIP_SKIP_GIT=1, ACR pull deploy)"
  cd "$INSTALL_DIR"
else
  echo "==> Fetching ${BRANCH} in ${INSTALL_DIR}"
  cd "$INSTALL_DIR"
  if [[ ! -f "$GIT_KEY" ]]; then
    echo "Missing git SSH key: $GIT_KEY" >&2
    exit 1
  fi
  sudo -u "$DEPLOY_USER" --preserve-env=GIT_SSH_COMMAND \
    git fetch origin "$BRANCH"
  sudo -u "$DEPLOY_USER" --preserve-env=GIT_SSH_COMMAND \
    git checkout -B "$BRANCH" "origin/${BRANCH}"
  sudo -u "$DEPLOY_USER" git log -1 --oneline
fi

load_deploy_env_file() {
  local deploy_env="${PAPERCLIP_DEPLOY_ENV_FILE:-/run/paperclip-deploy.env}"
  [[ -f "$deploy_env" ]] || return 0
  if grep -q '^{' "$deploy_env" 2>/dev/null; then
    echo "==> Loading deploy env from ${deploy_env} (JSON)"
    PAPERCLIP_IMAGE="${PAPERCLIP_IMAGE:-$(jq -r '.PAPERCLIP_IMAGE // empty' "$deploy_env")}"
    ACR_REGISTRY="${ACR_REGISTRY:-$(jq -r '.ACR_REGISTRY // empty' "$deploy_env")}"
    ACR_ACCESS_TOKEN="${ACR_ACCESS_TOKEN:-$(jq -r '.ACR_ACCESS_TOKEN // empty' "$deploy_env")}"
    PAPERCLIP_SKIP_GIT="${PAPERCLIP_SKIP_GIT:-$(jq -r '.PAPERCLIP_SKIP_GIT // empty' "$deploy_env")}"
    export PAPERCLIP_IMAGE ACR_REGISTRY ACR_ACCESS_TOKEN PAPERCLIP_SKIP_GIT
    return 0
  fi
  echo "==> Loading deploy env from ${deploy_env}"
  set -a
  # shellcheck disable=SC1090
  source "$deploy_env"
  set +a
}

load_deploy_env_file

set -a
# shellcheck disable=SC1090
source "$ENV_FILE"
set +a
export BETTER_AUTH_SECRET

acr_login() {
  if [[ -n "${ACR_ACCESS_TOKEN:-}" && -n "${ACR_REGISTRY:-}" ]]; then
    echo "==> Logging in to ${ACR_REGISTRY} (short-lived token)"
    echo "$ACR_ACCESS_TOKEN" | docker login "$ACR_REGISTRY" \
      -u 00000000-0000-0000-0000-000000000000 --password-stdin
    return 0
  fi
  if [[ ! -f "$ACR_ENV_FILE" ]]; then
    echo "Missing ACR credentials: set ACR_ACCESS_TOKEN or create $ACR_ENV_FILE" >&2
    echo "For manual deploy: run deploy/ansible/scripts/setup-host-acr-auth.sh" >&2
    exit 1
  fi
  # shellcheck disable=SC1090
  source "$ACR_ENV_FILE"
  if [[ -z "${ACR_REGISTRY:-}" || -z "${ACR_USERNAME:-}" || -z "${ACR_PASSWORD:-}" ]]; then
    echo "ACR env file must set ACR_REGISTRY, ACR_USERNAME, ACR_PASSWORD" >&2
    exit 1
  fi
  echo "==> Logging in to ${ACR_REGISTRY}"
  echo "$ACR_PASSWORD" | docker login "$ACR_REGISTRY" -u "$ACR_USERNAME" --password-stdin
}

free_docker_disk() {
  echo "==> Docker disk before cleanup"
  df -h / | tail -1
  docker system df || true
  # Drop unused images/layers so pulls do not fail with "no space left on device".
  docker image prune -af --filter "until=24h" 2>/dev/null || docker image prune -af || true
  docker builder prune -af 2>/dev/null || true
  if [[ -n "${PAPERCLIP_IMAGE:-}" ]]; then
    image_repo="${PAPERCLIP_IMAGE%:*}"
    keep_tag="${PAPERCLIP_IMAGE##*:}"
    while read -r stale_image; do
      [[ -z "$stale_image" ]] && continue
      stale_tag="${stale_image##*:}"
      [[ "$stale_tag" == "$keep_tag" || "$stale_tag" == "production" ]] && continue
      docker rmi "$stale_image" 2>/dev/null || true
    done < <(docker images "$image_repo" --format '{{.Repository}}:{{.Tag}}' 2>/dev/null || true)
  fi
  echo "==> Docker disk after cleanup"
  df -h / | tail -1
  docker system df || true
}

ACTIVE_COMPOSE="$COMPOSE_FILE"
if [[ -z "${PAPERCLIP_IMAGE:-}" ]]; then
  ACTIVE_COMPOSE="$LEGACY_COMPOSE_FILE"
fi

if [[ -n "${PAPERCLIP_IMAGE:-}" ]]; then
  echo "==> Pull deploy (${COMPOSE_FILE})"
  echo "    Image: ${PAPERCLIP_IMAGE}"
  acr_login
  echo "==> Pulling image"
  docker pull "$PAPERCLIP_IMAGE"
  docker compose -f "$COMPOSE_FILE" up -d --remove-orphans
else
  echo "==> Legacy on-host build (${LEGACY_COMPOSE_FILE}) — prefer PAPERCLIP_IMAGE + ACR"
  export DOCKER_BUILDKIT=1
  export COMPOSE_DOCKER_CLI_BUILD=1
  export NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=2048}"
  docker compose -f "$LEGACY_COMPOSE_FILE" stop paperclip 2>/dev/null || true
  docker compose -f "$LEGACY_COMPOSE_FILE" build paperclip
  docker compose -f "$LEGACY_COMPOSE_FILE" up -d
fi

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
  docker compose -f "$ACTIVE_COMPOSE" ps
  docker compose -f "$ACTIVE_COMPOSE" logs --tail 80 paperclip || true
  exit 1
fi

echo "Local health OK:"
curl -sS "$HEALTH_URL"
echo

# Cleanup runs AFTER the new container is confirmed healthy, not before: free_docker_disk's
# stale-image removal only works once the OLD image is actually orphaned (no container
# referencing it). Running it pre-deploy (the previous position) meant the old image was
# still in active use at prune time, so docker rmi always silently no-op'd (swallowed by
# `|| true`) and dead tags accumulated every single deploy - confirmed via disk usage
# (82% full, ~3.66GB/deploy) before this fix.
if [[ -n "${PAPERCLIP_IMAGE:-}" ]]; then
  free_docker_disk
fi

if curl -sf "$PUBLIC_HEALTH_URL" >/dev/null; then
  echo "Public health OK: ${PUBLIC_HEALTH_URL}"
  curl -sS "$PUBLIC_HEALTH_URL"
  echo
else
  echo "Warning: public health check failed (${PUBLIC_HEALTH_URL}); local is healthy."
fi


deploy_monitoring_stack() {
  local monitoring_compose="deploy/hosted/monitoring/docker-compose.monitoring.yml"
  if [[ ! -f "$monitoring_compose" ]]; then
    echo "==> Monitoring compose not found; skipping COGS stack"
    return 0
  fi
  echo "==> Starting COGS monitoring stack (Prometheus + Grafana)"
  local compose_args=()
  if [[ -f "$LEGACY_COMPOSE_FILE" ]]; then
    compose_args=(-f "$LEGACY_COMPOSE_FILE")
  elif [[ -f "$COMPOSE_FILE" ]]; then
    compose_args=(-f "$COMPOSE_FILE")
  fi
  compose_args+=(-f "$monitoring_compose")
  docker compose "${compose_args[@]}" up -d prometheus grafana

  echo "==> Verifying Prometheus target paperclip-api"
  ok=0
  for _ in $(seq 1 30); do
    if curl -sf "http://127.0.0.1:${PROMETHEUS_PORT:-9090}/api/v1/targets" \
      | jq -e '.data.activeTargets[] | select(.labels.job=="paperclip-api" and .health=="up")' >/dev/null 2>&1; then
      ok=1
      break
    fi
    sleep 2
  done
  if [[ "$ok" -eq 1 ]]; then
    echo "Prometheus target paperclip-api: up"
  else
    echo "Warning: Prometheus target paperclip-api not healthy yet (check :9090/targets)"
  fi
}

deploy_monitoring_stack

echo "==> Deploy complete"
