# Paperclip AWS deployment (t4g.large Graviton)

Ansible playbook for **initial** provision of Paperclip as a control-plane-only
host on AWS: EC2 Graviton + SSM + Docker + Caddy + Postgres.

Ongoing deploys use GitHub Actions on push to `production` (SSM SendCommand, no
GitHub IP allowlisting) — see [deploy/hosted/README.md](../hosted/README.md).
One-time IAM setup: `scripts/setup-github-actions-ssm-deploy.sh`.

Phantom Agent execution stays on your k3s cluster; this box serves the UI/API.

## Prerequisites

On your laptop (control node):

```bash
pip install ansible
cd deploy/ansible
ansible-galaxy collection install -r requirements.yml
```

AWS credentials configured (`aws sts get-caller-identity` works).

## Configure

```bash
cd deploy/ansible

cp inventory/hosts.example.yml inventory/hosts.yml
cp group_vars/paperclip/vault.example.yml group_vars/paperclip/vault.yml

# Edit vars.yml if subnet/SG/domain differ
# Edit vault.yml: BETTER_AUTH_SECRET (openssl rand -hex 32) + Google OAuth client (required for SSO)

ansible-vault encrypt group_vars/paperclip/vault.yml
```

### GitHub access (git deploy mode)

Default `paperclip_deploy_mode: git` clones `git@github.com:PhantomOrganization/paperclip.git`
on the EC2 host using `~/.ssh/phantom`.

1. Add `~/.ssh/phantom.pub` to GitHub (pick one):
   - **Deploy key** (recommended): repo → Settings → Deploy keys → add key (read-only)
   - **User SSH key**: GitHub → Settings → SSH and GPG keys → New SSH key
2. Push the deploy branch so EC2 can fetch it:
   `git push -u origin HEAD`
3. Confirm: `ssh -i ~/.ssh/phantom -o IdentitiesOnly=yes -T git@github.com`

This key is only used to clone Paperclip source for install. It is not passed to AI agents.

Fallback without GitHub on EC2: set `paperclip_deploy_mode: rsync` in `vars.yml`.

`vault.yml` is gitignored. Never commit unencrypted secrets.

## Deploy

```bash
ansible-playbook site.yml --ask-vault-pass
```

## Access the instance

### SSM Session Manager (no SSH key required)

AWS Console → EC2 → `paperclip-control-plane` → **Connect** → **Session Manager**

```bash
aws ssm start-session --target "$(aws ec2 describe-instances \
  --filters Name=tag:Name,Values=paperclip-control-plane Name=instance-state-name,Values=running \
  --query 'Reservations[0].Instances[0].InstanceId' --output text)"
```

The playbook creates IAM role `paperclip-ec2-ssm-role` with `AmazonSSMManagedInstanceCore`.

### SSH (optional)

Uses key pair `distributed-service-key` and your existing security groups.

## After deploy

1. DNS: `paperclip.phantomagent.io` → Elastic IP (from playbook output)
2. Google OAuth (before or right after deploy):
   - Redirect URI: `https://paperclip.phantomagent.io/api/auth/callback/google`
   - Client ID + secret in `vault.yml` (`paperclip_google_sso_enabled: true` in vars.yml)
3. First admin (if email/password bootstrap is still needed before SSO is wired in app code):

   ```bash
   pnpm paperclipai auth bootstrap-ceo --base-url https://paperclip.phantomagent.io
   ```

4. Lock sign-up: set `paperclip_auth_disable_sign_up: true` in `vars.yml` and re-run playbook

## Defaults (vars.yml)

| Setting | Value |
|---------|--------|
| Instance | t4g.large, 30 GB gp3, 8 GB swap |
| VPC / subnet | `vpc-9b840ce1` / `subnet-d4a5d9b3` |
| Security groups | `paperclip-control-plane` (80/443), `developer access` (SSH from dev IPs) |
| Mode | `authenticated` + `public` |
| Repo | `PhantomOrganization/paperclip` @ `main` |

## Teardown

Set `paperclip_state: absent` in vars.yml (extend `aws_ec2` role with terminate tasks) or terminate manually in AWS console.
