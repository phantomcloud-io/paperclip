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
# Retain newest N paperclip image tags (plus any in-use / PAPERCLIP_IMAGE / :production).
PAPERCLIP_IMAGE_KEEP_COUNT="${PAPERCLIP_IMAGE_KEEP_COUNT:-2}"
# Fail deploy before pull if root has less free space than this (KiB). ~4G image extract needs headroom.
PAPERCLIP_MIN_FREE_KB="${PAPERCLIP_MIN_FREE_KB:-8388608}"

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

root_free_kb() {
  df -Pk / | awk 'NR==2 { print $4 }'
}

require_disk_headroom() {
  local free_kb
  free_kb="$(root_free_kb)"
  if [[ -z "$free_kb" || ! "$free_kb" =~ ^[0-9]+$ ]]; then
    echo "ERROR: could not read free space on /" >&2
    df -h / || true
    exit 1
  fi
  if (( free_kb < PAPERCLIP_MIN_FREE_KB )); then
    local free_gb min_gb
    free_gb="$(awk -v k="$free_kb" 'BEGIN { printf "%.1f", k / 1024 / 1024 }')"
    min_gb="$(awk -v k="$PAPERCLIP_MIN_FREE_KB" 'BEGIN { printf "%.1f", k / 1024 / 1024 }')"
    echo "ERROR: insufficient disk before docker pull: ${free_gb}GiB free on / (need ≥ ${min_gb}GiB)." >&2
    echo "Prune reclaimable Docker data, or grow the root volume (recommended 50–60GiB while images ~4GiB)." >&2
    df -h / || true
    docker system df || true
    exit 1
  fi
  echo "==> Disk headroom OK: $(awk -v k="$free_kb" 'BEGIN { printf "%.1f", k / 1024 / 1024 }')GiB free on / (min $(awk -v k="$PAPERCLIP_MIN_FREE_KB" 'BEGIN { printf "%.1f", k / 1024 / 1024 }')GiB)"
}

# Remove old paperclip ACR tags, keeping newest PAPERCLIP_IMAGE_KEEP_COUNT plus
# in-use images, PAPERCLIP_IMAGE (deploy target), and :production.
prune_stale_paperclip_images() {
  local image_repo="${1:-}"
  [[ -n "$image_repo" ]] || return 0

  local -A keep=()
  local ref i=0

  while read -r ref; do
    [[ -n "$ref" ]] || continue
    keep["$ref"]=1
  done < <(docker ps --format '{{.Image}}' 2>/dev/null || true)

  if [[ -n "${PAPERCLIP_IMAGE:-}" ]]; then
    keep["$PAPERCLIP_IMAGE"]=1
  fi
  keep["${image_repo}:production"]=1

  while read -r ref; do
    [[ -z "$ref" || "$ref" == *':<none>' ]] && continue
    if (( i < PAPERCLIP_IMAGE_KEEP_COUNT )); then
      keep["$ref"]=1
      i=$((i + 1))
    fi
  done < <(
    docker images "$image_repo" --format '{{.Repository}}:{{.Tag}}\t{{.CreatedAt}}' 2>/dev/null \
      | grep -v ':<none>' \
      | sort -t$'\t' -k2,2r \
      | cut -f1 || true
  )

  while read -r ref; do
    [[ -z "$ref" || "$ref" == *':<none>' ]] && continue
    if [[ -n "${keep[$ref]:-}" ]]; then
      echo "    keep $ref"
      continue
    fi
    echo "    remove $ref"
    docker rmi "$ref" 2>/dev/null || true
  done < <(docker images "$image_repo" --format '{{.Repository}}:{{.Tag}}' 2>/dev/null || true)
}

# Reclaim Docker disk. Safe while containers run: never removes in-use images.
# WHY: post-only cleanup left pull peak = old image + new extract + build cache on a 30G root.
# The previous `image prune --filter until=24h` also skipped same-day orphan SHAs when the
# filtered prune exited 0, so reclaimable tags piled up between frequent deploys.
free_docker_disk() {
  local phase="${1:-cleanup}"
  echo "==> Docker disk before cleanup (${phase})"
  df -h / | tail -1
  docker system df || true

  echo "==> Pruning build cache"
  docker builder prune -af 2>/dev/null || true

  if [[ -n "${PAPERCLIP_IMAGE:-}" ]]; then
    echo "==> Pruning stale ${PAPERCLIP_IMAGE%:*} tags (keep newest ${PAPERCLIP_IMAGE_KEEP_COUNT} + in-use)"
    prune_stale_paperclip_images "${PAPERCLIP_IMAGE%:*}"
  fi

  echo "==> Pruning unused images (in-use protected)"
  docker image prune -af || true

  echo "==> Docker disk after cleanup (${phase})"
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
  # Reclaim before pull so peak usage (running image + new extract) fits on root.
  free_docker_disk "pre-pull"
  require_disk_headroom
  echo "==> Pulling image"
  docker pull "$PAPERCLIP_IMAGE"
  docker compose -f "$COMPOSE_FILE" up -d --remove-orphans
else
  echo "==> Legacy on-host build (${LEGACY_COMPOSE_FILE}) — prefer PAPERCLIP_IMAGE + ACR"
  export DOCKER_BUILDKIT=1
  export COMPOSE_DOCKER_CLI_BUILD=1
  export NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=2048}"
  free_docker_disk "pre-build"
  require_disk_headroom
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

# Post-switch cleanup: outgoing image is orphaned once the new container is healthy.
# Pre-pull already freed builders/stale SHAs; this removes the just-replaced tag.
if [[ -n "${PAPERCLIP_IMAGE:-}" ]]; then
  free_docker_disk "post-deploy"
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
