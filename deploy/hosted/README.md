# Hosted Paperclip deploy (GitHub Actions)

Deploys `production` to the EC2 control plane at `paperclip.phantomagent.io`.

## How it works

1. Push to `production` (or run **Actions → Deploy production → Run workflow**).
2. GitHub Actions SSHs to the host.
3. Host pulls `origin/production` and runs `deploy/hosted/deploy-remote.sh`
   (`docker compose -f docker/docker-compose.yml up -d --build`).
4. Workflow checks `https://paperclip.phantomagent.io/api/health`.

There is **no** auto-deploy from `main`. Promote with:

```bash
git checkout production
git merge main
git push origin production
```

## One-time GitHub secrets

Repo → **Settings → Secrets and variables → Actions**:

| Secret | Example |
|--------|---------|
| `PAPERCLIP_DEPLOY_HOST` | `34.233.37.103` or `paperclip.phantomagent.io` |
| `PAPERCLIP_DEPLOY_USER` | `ubuntu` |
| `PAPERCLIP_DEPLOY_SSH_KEY` | Private key authorized on the host (e.g. `~/.ssh/phantom`) |

Optional **variable** (not secret):

| Variable | Default |
|----------|---------|
| `PAPERCLIP_PUBLIC_HEALTH_URL` | `https://paperclip.phantomagent.io/api/health` |

The host must already have:

- `/opt/paperclip/src` git checkout (with `github_phantom` deploy key)
- `/opt/paperclip/paperclip.env` (from Ansible)
- Docker + compose
- Passwordless `sudo` for the deploy user (for `docker` / deploy script)

## Manual deploy (same script)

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
