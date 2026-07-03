# Paperclip AWS deployment (t4g.small)

Ansible playbook to run Paperclip as a **control-plane-only** host on AWS:
EC2 Graviton + SSM Session Manager + Docker + Caddy + embedded Postgres.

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
# Edit vault.yml: BETTER_AUTH_SECRET (openssl rand -hex 32), Google OAuth optional

ansible-vault encrypt group_vars/paperclip/vault.yml
```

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

1. DNS: `paperclip.phantomcloud.io` → Elastic IP (from playbook output)
2. Google OAuth redirect: `https://paperclip.phantomcloud.io/api/auth/callback/google`
3. First admin (public mode):

   ```bash
   pnpm paperclipai auth bootstrap-ceo --base-url https://paperclip.phantomcloud.io
   ```

4. Lock sign-up: set `paperclip_auth_disable_sign_up: true` in `vars.yml` and re-run playbook

## Defaults (vars.yml)

| Setting | Value |
|---------|--------|
| Instance | t4g.small, 30 GB gp3 |
| VPC / subnet | `vpc-9b840ce1` / `subnet-d4a5d9b3` |
| Security groups | common-ports, developer access |
| Mode | `authenticated` + `public` |
| Repo | `PhantomOrganization/paperclip` @ `main` |

## Teardown

Set `paperclip_state: absent` in vars.yml (extend `aws_ec2` role with terminate tasks) or terminate manually in AWS console.
