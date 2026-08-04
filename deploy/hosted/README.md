# Hosted Paperclip deploy (GitHub Actions + ACR)

Deploys `main` to the EC2 control plane at `paperclip.phantomagent.io`.

## How it works

1. Push to `main` (or run **Actions → Deploy production → Run workflow**).
2. **Job 1 — Build:** GHA builds a native `linux/arm64` Docker image on `ubuntu-24.04-arm`
   (matches Graviton EC2; avoids slow QEMU cross-builds on x86) and pushes to ACR:
   `phantomagent.azurecr.io/paperclip:<sha>` and `:production` (~5–10 min warm cache).
   Uses GHA + ACR layer cache and a split Dockerfile (agent CLIs cached separately).
3. **Job 2 — Deploy:** GHA uses SSM to run `deploy/hosted/deploy-remote.sh` on the host with
   `PAPERCLIP_IMAGE` set — **prune → pull + restart** (~1–3 min). Before pull the script:
   - prunes Docker build cache
   - removes old `phantomagent.azurecr.io/paperclip:*` tags (keeps newest
     `PAPERCLIP_IMAGE_KEEP_COUNT` default 2, plus in-use / deploy target / `:production`)
   - prunes other unused images
   - fails fast if root free space is below `PAPERCLIP_MIN_FREE_KB` (default 8 GiB)
   After local health OK it prunes again so the outgoing SHA is removed.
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

With ACR pull deploys (`PAPERCLIP_SKIP_GIT=1`), **on-host builds are gone** — runtime fits
`t4g.medium`/`t4g.large`, but **root disk must fit pull peak**:

| Consumer | Typical |
|----------|---------|
| Running `paperclip` image | ~3–4 GiB (grows with bundled agent CLIs) |
| New image extract during pull | ~same again until old tag pruned |
| Docker build cache (legacy / stray) | can be multi‑GiB if not pruned |
| OS + `/opt/paperclip` data + monitoring | remainder |

**30 GiB root is tight** once the app image is ~4 GiB (observed: 93% full / 2.1 GiB free →
`no space left on device` mid-extract). Automated prune + 8 GiB free-space gate in
`deploy-remote.sh` prevent most recurrence. If images stay ~4 GiB, **grow root to 50–60 GiB**
(follow-up; `ec2_volume_size_gb` in `deploy/ansible/group_vars/paperclip/vars.yml` for new
hosts — existing volume needs an AWS modify-volume + `growpart`/`resize2fs` on the instance).

Keep **8 GB swap** as cheap RAM insurance (`deploy/ansible/scripts/ensure-host-stability.sh`).

Override thresholds on the host env if needed:

| Env | Default | Meaning |
|-----|---------|---------|
| `PAPERCLIP_IMAGE_KEEP_COUNT` | `2` | Newest tags to retain (plus in-use / target / `:production`) |
| `PAPERCLIP_MIN_FREE_KB` | `8388608` (8 GiB) | Abort before pull if free space is below this |

## Network (security groups)

Dedicated SG **`paperclip-control-plane`** (80/443) + **`developer access`** (SSH from dev IPs).
Deploy uses SSM, not inbound GitHub IPs.

## Adapter / plugin packages

Phantom facade adapters publish from
[PhantomOrganization/integrations](https://github.com/PhantomOrganization/integrations)
— separate from this host deploy.
