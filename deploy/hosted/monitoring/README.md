# Hosted Paperclip COGS Monitoring (PHA-1053)

Prometheus scrape + Grafana dashboard for per-tenant COGS metrics from [metering-spec §8](/PHA/issues/PHA-1045#document-metering-spec).

## Metric families (all panels)

| Panel | Metric family |
|-------|---------------|
| Heartbeats / org / 24h, Heartbeat p95 | `paperclip_heartbeat_duration_ms` |
| DB bytes by table | `paperclip_db_bytes` |
| S3 bytes by prefix | `paperclip_s3_bytes` |
| Governance events / 24h | `paperclip_governance_events_total` |
| Active agent slots | `paperclip_agent_slots_active` |
| Orphan workspaces, Classification breakdown | `paperclip_orphan_execution_workspaces` |

## Quick start (hosted EC2)

From repo root on the control plane host:

```bash
cd /opt/paperclip/src
docker compose \
  -f docker/docker-compose.yml \
  -f deploy/hosted/monitoring/docker-compose.monitoring.yml \
  up -d prometheus grafana
```

- Prometheus: `http://localhost:9090`
- Grafana: `http://localhost:3000` (default admin/changeme — set `GRAFANA_ADMIN_PASSWORD`)
- Dashboard UID: `paperclip-tenant-cogs` — **Hosted Paperclip — Tenant COGS**

## Verification

```bash
# Metrics endpoint (staging/production API)
curl -sS https://paperclip.phantomagent.io/metrics | grep -E '^paperclip_(heartbeat|db_bytes|s3_bytes|governance|agent_slots|orphan)'

# Prometheus targets (after stack up)
curl -sS http://localhost:9090/api/v1/targets | jq '.data.activeTargets[] | {job, health}'
```

## Production notes

- Restrict Grafana/Prometheus ports via security group or Caddy reverse proxy.
- Set strong `GRAFANA_ADMIN_PASSWORD` in host env before enabling.
- Recording rules and cost-protection alerts live in `prometheus-rules.yaml`.