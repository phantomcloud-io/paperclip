# Hosted Paperclip deploy (GitHub Actions)

Deploys `production` to the EC2 control plane at `paperclip.phantomagent.io`.

## Host stability

The production host runs `docker compose build` (Vite + full monorepo). On a **4 GB**
instance without swap this triggers **OOM kills**, reboots, and SSM `ConnectionLost`.

Baseline hardening:

| Fix | Why |
|-----|-----|
| **8 GB swap** | Absorbs Vite/build spikes without killing the kernel |
| **Deploy flock lock** | Only one build at a time (no stacked GHA + manual deploys) |
| **Stop app before build** | Frees RAM; Postgres stays up |
| **`NODE_OPTIONS=--max-old-space-size=2048`** | Caps Node heap during Docker build |
| **`t4g.large` (8 GB RAM)** | Recommended instance type in Ansible vars |

One-shot apply on a reachable host:

```bash
chmod +x deploy/ansible/scripts/ensure-host-stability.sh
./deploy/ansible/scripts/ensure-host-stability.sh
```

Resize instance type (requires brief downtime):

```bash
aws ec2 stop-instances --instance-ids i-0084b5e08bf294cf5
aws ec2 modify-instance-attribute --instance-id i-0084b5e08bf294cf5 --instance-type t4g.large
aws ec2 start-instances --instance-ids i-0084b5e08bf294cf5
```

## How it works

1. Push to `production` (or run **Actions → Deploy production → Run workflow**).
2. GitHub Actions assumes an AWS IAM role (OIDC) and runs the deploy script on the host
   via **SSM SendCommand** — no inbound SSH from GitHub IP ranges required.
3. Host runs `deploy/hosted/deploy-remote.sh` (`docker compose -f docker/docker-compose.yml up -d --build`).
4. Workflow checks `https://paperclip.phantomagent.io/api/health`.

There is **no** auto-deploy from `main`. Promote with:

```bash
git checkout production
git merge main
git push origin production
```

## One-time AWS + GitHub setup

### 1. IAM role for GitHub Actions (SSM deploy)

On a machine with AWS admin credentials:

```bash
cd deploy/ansible/scripts
./setup-github-actions-ssm-deploy.sh
```

This creates role `paperclip-github-actions-deploy` trusted for `PhantomOrganization/paperclip`
via GitHub OIDC. The EC2 instance must already have SSM agent online (`paperclip-ec2-ssm-role`).

### 2. GitHub secrets and variables

Repo → **Settings → Secrets and variables → Actions**:

| Secret | Value |
|--------|--------|
| `AWS_DEPLOY_ROLE_ARN` | Output from setup script (`arn:aws:iam::<account-id>:role/paperclip-github-actions-deploy`) |

Optional **variable**:

| Variable | Default |
|----------|---------|
| `PAPERCLIP_DEPLOY_INSTANCE_ID` | `i-0084b5e08bf294cf5` |
| `PAPERCLIP_PUBLIC_HEALTH_URL` | `https://paperclip.phantomagent.io/api/health` |

**Remove obsolete SSH secrets** (no longer used by the workflow):

- `PAPERCLIP_DEPLOY_HOST`
- `PAPERCLIP_DEPLOY_USER`
- `PAPERCLIP_DEPLOY_SSH_KEY`

The host must already have:

- `/opt/paperclip/src` git checkout (with `github_phantom` deploy key)
- `/opt/paperclip/paperclip.env` (from Ansible)
- Docker + compose
- Passwordless `sudo` for the deploy user (for `docker` / deploy script)

### Network (security groups)

The Paperclip EC2 instance uses dedicated SG **`paperclip-control-plane`** (public 80/443 only)
plus **`developer access`** (SSH from developer `/32` IPs). It does **not** use the shared
`common-ports` group (that stays on the k3s dev node for NodePort ranges). Deploy uses SSM,
not inbound SSH from GitHub.

## Manual deploy (same script)

```bash
# SSM (no SSH key)
aws ssm start-session --target i-0084b5e08bf294cf5
sudo bash /opt/paperclip/src/deploy/hosted/deploy-remote.sh
```

Or over SSH from a developer IP:

```bash
ssh -i ~/.ssh/phantom ubuntu@34.233.37.103
sudo bash /opt/paperclip/src/deploy/hosted/deploy-remote.sh
```

If the script is not on the host yet:

```bash
cd /opt/paperclip/src
sudo -u ubuntu GIT_SSH_COMMAND='ssh -i /home/ubuntu/.ssh/github_phantom -o IdentitiesOnly=yes' \
  git fetch origin production && \
sudo -u ubuntu GIT_SSH_COMMAND='ssh -i /home/ubuntu/.ssh/github_phantom -o IdentitiesOnly=yes' \
  git checkout -B production origin/production
sudo bash /opt/paperclip/src/deploy/hosted/deploy-remote.sh
```

## Adapter / plugin packages

Phantom facade adapters publish from
[PhantomOrganization/integrations](https://github.com/PhantomOrganization/integrations)
(`publish-packages.yml`, manual). After npm publish, reinstall/reload adapters
in Paperclip Adapter manager — that is separate from this host deploy.
