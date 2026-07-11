# Hosted Paperclip deploy (GitHub Actions + ACR)

Deploys `main` to the EC2 control plane at `paperclip.phantomagent.io`.

## How it works

1. Push to `main` (or run **Actions → Deploy production → Run workflow**).
2. **Job 1 — Build:** GHA builds a native `linux/arm64` Docker image on `ubuntu-24.04-arm`
   (matches Graviton EC2; avoids slow QEMU cross-builds on x86) and pushes to ACR:
   `phantomagent.azurecr.io/paperclip:<sha>` and `:production` (~5–10 min warm cache).
   Uses GHA + ACR layer cache and a split Dockerfile (agent CLIs cached separately).
3. **Job 2 — Deploy:** GHA uses SSM to run `deploy/hosted/deploy-remote.sh` on the host with
   `PAPERCLIP_IMAGE` set — **pull + restart only** (~1–3 min; prunes stale images before pull).
4. Workflow checks `https://paperclip.phantomagent.io/api/health`.

Same pattern as `PhantomOrganization/orchestrator` (Azure login → ACR push → deploy hook).

Deploys automatically on every push to `main` — no separate promotion step.
(`main` and `production` were made identical and the deploy trigger now
points at `main`; the `production` branch itself is not yet deleted.)

## One-time setup

### 1. GitHub secrets (ACR build)

Copy from another Phantom repo (e.g. `orchestrator`) or set on `PhantomOrganization/paperclip`:

| Secret | Example |
|--------|---------|
| `REGISTRY_LOGIN_SERVER` | `phantomagent.azurecr.io` |
| `AZURE_CLIENT_ID` | Azure service principal |
| `AZURE_TENANT_ID` | Azure tenant |
| `AZURE_SUBSCRIPTION_ID` | Azure subscription |

### 2. GitHub secrets (SSM deploy)

| Secret | Value |
|--------|--------|
| `AWS_DEPLOY_ROLE_ARN` | From `deploy/ansible/scripts/setup-github-actions-ssm-deploy.sh` |

Optional **variable**: `PAPERCLIP_DEPLOY_INSTANCE_ID` (default `i-0084b5e08bf294cf5`)

### 3. ACR pull credentials on EC2

The host must pull from `phantomagent.azurecr.io` (same creds as k8s `phantom-acr-auth`):

```bash
chmod +x deploy/ansible/scripts/setup-host-acr-auth.sh
ACR_USERNAME=development ACR_PASSWORD='...' ./deploy/ansible/scripts/setup-host-acr-auth.sh
```

Writes `/opt/paperclip/acr.env` (mode 600).

### 4. Create ACR repository (once)

```bash
az acr repository show --name phantomagent --repository paperclip \
  || az acr repository create --name phantomagent --repository paperclip
```

## Manual deploy

```bash
export PAPERCLIP_IMAGE=phantomagent.azurecr.io/paperclip:production
ssh -i ~/.ssh/phantom ubuntu@34.233.37.103 \
  "export PAPERCLIP_IMAGE=${PAPERCLIP_IMAGE} && sudo -E bash /opt/paperclip/src/deploy/hosted/deploy-remote.sh"
```

## Host sizing

With ACR pull deploys, **on-host builds are gone** — `t4g.medium` is likely enough again for runtime.
Keep **8 GB swap** as cheap insurance (`deploy/ansible/scripts/ensure-host-stability.sh`).

## Network (security groups)

Dedicated SG **`paperclip-control-plane`** (80/443) + **`developer access`** (SSH from dev IPs).
Deploy uses SSM, not inbound GitHub IPs.

## Adapter / plugin packages

Phantom facade adapters publish from
[PhantomOrganization/integrations](https://github.com/PhantomOrganization/integrations)
— separate from this host deploy.
