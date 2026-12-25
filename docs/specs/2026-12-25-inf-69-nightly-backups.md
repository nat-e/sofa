# Back up workspaces every night

**Status:** Approved  
**Date:** 2026-12-25  
**Ticket:** [INF-69](https://linear.app/kotor/issue/INF-69/back-up-workspaces-every-night)

## Goal & Outcome

Back up every Sofa workspace volume on `klabs-kflix-2770800` every night to Hetzner Object Storage (`kflix-backups` in `fsn1`) in its own encrypted, deduplicated `restic` repository so uncommitted work, git history, Pi chats (`home/.pi`), and life project notes survive a deleted volume or dead server disk. Untrusted workspace pods and the Sofa control plane never see the Hetzner S3 key, and restoring a deleted workspace volume is a documented, single-command `restic restore` procedure.

## Scope & Non-Goals

- **In scope (`nat-e/klabs`):**
  - `terraform/live/config.hcl`: add `"sofa-backup"` to `backups.namespaces` so the existing `backups` Terragrunt unit provisions `Secret/kflix-backups-s3` (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`) in `sofa-backup` with zero OpenTofu module changes.
  - `k8s/apps/sofa-backup.yaml` and `k8s/components/sofa-backup/`:
    - Dedicated `Namespace/sofa-backup` (`pod-security.kubernetes.io/enforce: baseline`, `Prune=false,Delete=false` — `baseline` permits `CAP_DAC_OVERRIDE` on the read-only mount so `chmod 0000` test fixtures never cause `EACCES` exit `3`).
    - Static `local` `PersistentVolume/sofa-workspaces-backup` (`Retain`, `/var/mnt/sofa-workspaces`) + `PersistentVolumeClaim/sofa-workspaces-host` (`volumeName: sofa-workspaces-backup`), mounted **`readOnly: true`** by the nightly job.
    - Dedicated `SopsSecret/sofa-backup-restic` (`secrets/restic.yaml`) holding a separate `RESTIC_PASSWORD` for `sofa-workspaces/`.
    - Nightly `CronJob/sofa-workspace-backup` (`30 4 * * *` UTC, `docker.io/restic/restic:0.20.0`, `kflix-placement`, `readOnlyRootFilesystem: true`, `limits.memory: 2Gi`, `CAP_DAC_OVERRIDE` on `readOnly: true` mount) running `backup.sh` from a Kustomize-generated `ConfigMap`.
    - Strict `CiliumNetworkPolicy/sofa-backup` (deny all ingress; egress only DNS + `toFQDNs` for `fsn1.your-objectstorage.com` and `kflix-backups.fsn1.your-objectstorage.com` on TCP `443`).
    - `PrometheusRule/sofa-backup` (`kube_job_failed{condition="true"} == 1` and `max by (namespace)`) alerting when a nightly backup fails or is over 26 hours old.
  - `.github/scripts/check-sofa-backup.sh` wired into `.github/workflows/checks.yml` to unit-test `backup.sh` against a fake `restic` binary.
  - `terraform/README.md`: short bullet (< 50 words per `check-comments.sh`) under **Backups** documenting the Sofa repository, schedule, and restore command.
- **Out of scope:**
  - Any `nat-e/sofa` control-plane, schema, or CLI changes.
  - Backing up running service databases (`services/`) or prepared-copy PVCs (`prep-*`): prepared copies and `setupCommand` regenerate both cleanly.
  - Point-in-time or hourly workspace backups, or an automated `sofa restore` CLI subcommand.

## Architecture & Boundaries

```mermaid
flowchart LR
  subgraph kflix ["klabs-kflix-2770800 (HEL1)"]
    HOST["/var/mnt/sofa-workspaces\n(XFS, unshifted on-disk UID/GID 1000:1000)"]

    subgraph ns_ws ["Namespace: sofa-workspaces (restricted, hostUsers: false)"]
      WSP["Workspace pods ws-<id>\n(untrusted, NO S3 secret)"]
    end

    subgraph ns_bk ["Namespace: sofa-backup (baseline, readOnly mount)"]
      CJ["CronJob: sofa-workspace-backup\n(04:30 UTC, restic:0.20.0, CAP_DAC_OVERRIDE)"]
      SEC_S3["Secret: kflix-backups-s3\n(from OpenTofu backups unit)"]
      SEC_PW["Secret: sofa-backup-restic\n(from SopsSecret)"]
      PVC["PVC: sofa-workspaces-host\n(static local PV, Retain)"]
    end
  end

  subgraph fsn1 ["Hetzner Object Storage (FSN1)"]
    BKT["Bucket: kflix-backups"]
    P_PG["postgres/ (CNPG)"]
    P_VS["volsync/ (VolSync)"]
    P_SF["sofa-workspaces/\n(own restic repo & password)"]
  end

  subgraph mon ["Monitoring (CX33)"]
    PROM["PrometheusRule -> Alertmanager\n(Failed / TooOld > 26h)"]
  end

  WSP -->|"RW per-PVC XFS quota"| HOST
  PVC -.->|"local PV"| HOST
  CJ -->|"readOnly: true"| PVC
  CJ --> SEC_S3
  CJ --> SEC_PW
  CJ -->|"HTTPS :443 (toFQDNs fsn1 only)"| P_SF
  BKT --- P_PG
  BKT --- P_VS
  BKT --- P_SF
  PROM -.->|"kube-state-metrics"| CJ
```

| Path (`nat-e/klabs`) | Owns | Must not |
| --- | --- | --- |
| `terraform/live/config.hcl` | `backups.namespaces = ["kflix", "sofa-backup"]` | Put `kflix-backups-s3` in `sofa` or `sofa-workspaces` |
| `k8s/apps/sofa-backup.yaml` | Argo CD `Application` (no `manifest-generate-paths`, matching `kflix-placement` convention) | Skip `ServerSideApply=true` |
| `k8s/components/sofa-backup/` | Namespace (`baseline` PSS), static `local` PV/PVC, `SopsSecret`, `CronJob`, `backup.sh`, FQDN-locked `CiliumNetworkPolicy`, `PrometheusRule` | Set `fsGroup` on the host PV, use `hostPath`, mount `sofa-workspaces-host` RW in the CronJob, allow arbitrary HTTPS egress, or touch `postgres/` / `volsync/` prefixes |
| `.github/scripts/check-sofa-backup.sh` | Offline mocked tests for `backup.sh` in `checks.yml` | Require S3 or cluster credentials |
| `terraform/README.md` | Concise (< 50 words/bullet) backup/restore reference under **Backups** | Duplicate comments from manifests |

**Permission model (`baseline` PSS + `CAP_DAC_OVERRIDE` on `readOnly: true` mount):** Under Kubernetes user namespaces (`hostUsers: false`) with Linux `MOUNT_ATTR_IDMAP` on XFS, files written by workspace pods are stored unshifted on disk as UID/GID `1000:1000`. Running the backup container with `runAsUser: 0`, `readOnlyRootFilesystem: true`, `allowPrivilegeEscalation: false`, `capabilities: { drop: [ALL], add: [DAC_OVERRIDE] }`, and `readOnly: true` on `/workspaces` (allowed by `baseline` PSS, matching `kflix`, `frigate`, `storj`, and `sftp`) cannot write to the read-only VFS mount yet reliably reads `chmod 0000`/`0100` test fixtures without failing nightly runs or halting pruning, while preserving original `1000:1000` ownership metadata in restic snapshots. Never set `fsGroup` on any pod mounting `sofa-workspaces-host`.

## Manifests, Interfaces & Restore Procedure

### 1. OpenTofu & Secrets (`klabs`)

- **`terraform/live/config.hcl`:** Change `backups.namespaces = ["kflix"]` to `backups.namespaces = ["kflix", "sofa-backup"]`.
  - **Deploy order:** Merge the `k8s/` manifests first so Argo CD creates `Namespace/sofa-backup`, then merge the one-line `config.hcl` change (or re-run `apply.yml` via `workflow_dispatch`).
- **`k8s/components/sofa-backup/secrets/restic.yaml`:** `SopsSecret/sofa-backup-restic` (`sync-wave: "-1"`, encrypted to `master` and `cluster` age keys via `.sops.yaml`), producing `Secret/sofa-backup-restic` with `RESTIC_PASSWORD` (dedicated random 48-byte base64 secret, independent of VolSync's password and Git-recoverable via `master` age key).

### 2. Kubernetes Resources (`k8s/components/sofa-backup/`)

| Resource | Key specification |
| --- | --- |
| `kustomization.yaml` | `namespace: sofa-backup`; `components: [../kflix-placement]`; `resources`: `namespace.yaml`, `volume.yaml`, `secrets/restic.yaml`, `network_policy.yaml`, `cronjob.yaml`, `prometheus_rule.yaml`; `configMapGenerator` for `sofa-backup-script` from standalone `backup.sh`. |
| `Namespace/sofa-backup` | `argocd.argoproj.io/sync-wave: "-2"`, `argocd.argoproj.io/sync-options: Prune=false,Delete=false`, label `pod-security.kubernetes.io/enforce: baseline`. |
| `PersistentVolume/sofa-workspaces-backup` + `PVC/sofa-workspaces-host` | `Prune=false,Delete=false`, `persistentVolumeReclaimPolicy: Retain`, `storageClassName: ""`, `volumeName: sofa-workspaces-backup`, `accessModes: [ReadWriteOnce]`, `200Gi`, `local.path: /var/mnt/sofa-workspaces`, `claimRef: { namespace: sofa-backup, name: sofa-workspaces-host }`, `nodeAffinity`: `nodepool in [kflix]`. |
| `CronJob/sofa-workspace-backup` | `schedule: "30 4 * * *"` (`timeZone: Etc/UTC` — avoids `03:00` Postgres, `03:00+` `sofa prepare`, `:00` VolSync, and `04:00` monthly `raid-check`), `concurrencyPolicy: Forbid`, `successfulJobsHistoryLimit: 3`, `failedJobsHistoryLimit: 3`, `jobTemplate.spec`: `backoffLimit: 0`, `activeDeadlineSeconds: 7200`, `ttlSecondsAfterFinished: 86400`. |
| Pod spec (`cronjob.yaml`) | `automountServiceAccountToken: false`, `restartPolicy: Never`, `dnsConfig: { options: [{ name: ndots, value: "1" }] }`; pod `securityContext`: `runAsUser: 0`, `runAsGroup: 0`, `seccompProfile: { type: RuntimeDefault }` (**no `fsGroup`**). Container `backup`: `image: restic/restic:0.20.0@sha256:<digest>`, `command: ["/bin/sh", "/script/backup.sh"]`, `allowPrivilegeEscalation: false`, `readOnlyRootFilesystem: true`, `capabilities: { drop: [ALL], add: [DAC_OVERRIDE] }`, `resources: { requests: { cpu: 100m, memory: 256Mi }, limits: { memory: 2Gi } }`. |
| Env & volumes (`cronjob.yaml`) | Env: `RESTIC_REPOSITORY=s3:https://fsn1.your-objectstorage.com/kflix-backups/sofa-workspaces`, `AWS_DEFAULT_REGION=fsn1`, `RESTIC_CACHE_DIR=/cache`, `TMPDIR=/tmp`, `WORKSPACES_ROOT=/workspaces`; `envFrom`: `secretRef: kflix-backups-s3` + `secretRef: sofa-backup-restic`. Mounts: `sofa-workspaces-host` at `/workspaces` (**`readOnly: true`**), `sofa-backup-script` at `/script` (`readOnly: true`), `emptyDir`s at `/cache` (`1Gi`) and `/tmp` (`256Mi`). |
| `CiliumNetworkPolicy/sofa-backup` | `endpointSelector: {}`. **Ingress:** `[{}]` (deny all). **EgressDeny:** `toEntities: [host, remote-node, kube-apiserver]`. **Egress:** (1) `kube-system`/`k8s-app: kube-dns` UDP+TCP `53` with `rules.dns: [{ matchPattern: "*" }]`; (2) `toFQDNs`: `matchName: fsn1.your-objectstorage.com` and `matchName: kflix-backups.fsn1.your-objectstorage.com` on TCP `443` **only** (zero arbitrary internet exfiltration!). |

### 3. Nightly Backup Flow (`k8s/components/sofa-backup/backup.sh`)

- **Init & lock hygiene:** `restic cat config` (`0` = ready, `10` = `restic init`, anything else including `12` wrong password -> fail fast); `restic unlock` (removes stale locks >30 min).
- **Strict volume allowlist:** Only iterates real directories (`[ -d "$dir" ] && [ ! -L "$dir" ]`) matching `pvc-*_sofa-workspaces_ws-*` whose extracted `<id>` matches `^[a-z0-9][a-z0-9-]*$`. Automatically skips `prep-*`, symlinks, and any volume currently mid-clone (`[ -e "$dir/.sofa-cloning" ] && continue`, preventing restoring an incomplete clone that `init-workspace` would wipe!). Handles 0 volumes cleanly (exits `0`).
- **Relative snapshot root & exact anchored excludes:** Runs `cd "$dir"` and resolves `abs=$(pwd -P)` (immune to trailing slashes on `WORKSPACES_ROOT`), then runs:
  `restic backup --retry-lock 5m --host sofa-workspaces --tag="ws-${id}" --group-by host,tags --one-file-system --exclude-caches --exclude "${abs}/services" --exclude "${abs}/.sofa-cloning" --exclude node_modules --exclude target --exclude .cache .`
  - Preserves repo folders named `repos/*/services/`, skips workspace `/workspace/services` and `.sofa-cloning`, and skips build caches.
- **Isolation across workspaces:** A single workspace failing never aborts sibling backups. `restic forget --retry-lock 5m --host sofa-workspaces --group-by host,tags --keep-daily 14 --keep-weekly 4 --prune` runs ONLY when every workspace backup exited `0`; otherwise exits `1` so alerts fire.

### 4. Prometheus Alerts (`k8s/components/sofa-backup/prometheus_rule.yaml`)

Validates with `promtool check rules` in `checks.yml`, preserving the `namespace` label for Alertmanager `group_by: [alertname, cluster, namespace]`:

```yaml
apiVersion: monitoring.coreos.com/v1
kind: PrometheusRule
metadata:
  name: sofa-backup
spec:
  groups:
    - name: sofa-backup
      rules:
        - alert: SofaWorkspaceBackupFailed
          expr: |-
            max by (namespace) (
              kube_job_status_start_time{namespace="sofa-backup", job_name=~"sofa-workspace-backup-.*"}
              and on (namespace, job_name) kube_job_failed{namespace="sofa-backup", condition="true"} == 1
            )
            >
            (
              max by (namespace) (kube_cronjob_status_last_successful_time{namespace="sofa-backup", cronjob="sofa-workspace-backup"})
              or on () vector(0)
            )
          for: 5m
          labels:
            severity: warning
          annotations:
            summary: "Sofa's nightly workspace backup failed"
            description: "The latest sofa-workspace-backup Job failed. Check logs with `kubectl -n sofa-backup logs -l job-name=<job>`."
        - alert: SofaWorkspaceBackupTooOld
          expr: |-
            (
              time() - (
                max by (namespace) (kube_cronjob_status_last_successful_time{namespace="sofa-backup", cronjob="sofa-workspace-backup"})
                or max by (namespace) (kube_cronjob_created{namespace="sofa-backup", cronjob="sofa-workspace-backup"})
              )
            ) > 26 * 3600
          for: 15m
          labels:
            severity: warning
          annotations:
            summary: "Sofa's workspace backup is over 26 hours old"
            description: "sofa-workspace-backup has not succeeded in over 26 hours. Check `kubectl -n sofa-backup get cronjob,jobs`."
```

*(Note: manual ad-hoc `kubectl create job --from=cronjob/...` runs do not update `kube_cronjob_status_last_successful_time`; delete the failed CronJob Job or let the next scheduled run clear `SofaWorkspaceBackupFailed`.)*

### 5. Restore Procedure (Operator Runbook)

**Scenario A — Single workspace volume deleted (or corrupted), cluster healthy:**
1. Ensure a bound, stopped target PVC exists sized to fit the restored snapshot under its XFS quota:
   - **Existing workspace (`PVC/ws-<id>` deleted while `asleep`):** run `sofa wake <ws>` then `sofa sleep <ws>` (recreates `PVC/ws-<id>` with its XFS quota; `services/` starts empty and `setupCommand` re-initializes it on wake after restore).
   - **New workspace with fresh `services/` from prepared copy:** run `sofa new <project>`, wait until `running`, then `sofa sleep <new-ws>`.
2. Look up the target PV directory name:
   `PV=$(kubectl -n sofa-workspaces get pvc "ws-${TARGET_ID}" -o jsonpath='{.spec.volumeName}')`
3. Create a one-off restore Pod in `sofa-backup` (never `sofa-workspaces`!) via `kubectl -n sofa-backup create -f -` (using container `restic/restic:0.20.0`, `kflix` placement, `runAsUser: 0`, `CAP_DAC_OVERRIDE` + `CAP_CHOWN` + `CAP_FOWNER`, `readOnlyRootFilesystem: true`, `/tmp` + `/cache` `emptyDir`s, `sofa-workspaces-host` mounted RW at `/workspaces`, `kflix-backups-s3` + `sofa-backup-restic` secrets):
   ```sh
   dir="/workspaces/${PV}_sofa-workspaces_ws-${TARGET_ID}"
   [ -d "$dir" ]
   rm -rf "$dir/home" "$dir/repos" "$dir/.sofa-cloning"
   restic restore latest --host sofa-workspaces --tag="ws-${SOURCE_ID}" --target "$dir"
   touch "$dir/.sofa-initialized"
   chown 1000:1000 "$dir/.sofa-initialized"
   ```
   Deleting `.sofa-cloning` and touching `.sofa-initialized` guarantees INF-66's `init-workspace` never wipes the restored volume, while XFS `chattr +P` keeps all restored files under the PVC's project quota with their original `1000:1000` ownership. Delete the one-off Pod when done.
4. Run `sofa wake <ws>` (and `sofa attach <ws>`): `boot.ts` preserves uncommitted/untracked files, runs `pi --continue` to resume the restored chat, and runs `setupCommand` in `dev`.

**Scenario B — Full server or cluster loss (off-cluster restore from Mac):**
Decrypt `HETZNER_S3_ACCESS_KEY_ID` and `HETZNER_S3_SECRET_ACCESS_KEY` from `klabs/terraform/.env.json` (exported as `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`) and `.spec.secretTemplates[0].stringData.RESTIC_PASSWORD` from `klabs/k8s/components/sofa-backup/secrets/restic.yaml` via `sops`, then run `restic -r s3:https://fsn1.your-objectstorage.com/kflix-backups/sofa-workspaces snapshots` and `restic restore latest --tag="ws-<id>" --target ./restored-ws`.

## Key Decisions & Assumed Defaults

**Decisions:**
- **Dedicated `sofa-backup` namespace (`baseline` PSS, `CAP_DAC_OVERRIDE` on `readOnly: true` mount):** Isolates `kflix-backups-s3` from `sofa-workspaces`, `sofa`, and `kflix` while ensuring `chmod 0000` files inside workspaces never break nightly runs or halt pruning.
- **FQDN-locked `CiliumNetworkPolicy` (`toFQDNs` for Hetzner FSN1 S3 only):** Prevents arbitrary HTTPS exfiltration from the namespace holding the bucket-wide S3 key and avoids duplicating hardcoded node IP lists.
- **Static `local` PV (`Retain`, `volumeName: sofa-workspaces-backup`, no `fsGroup`) over `hostPath`:** Matches `kflix-foundation/data_volumes.yaml` and fails closed if `/var/mnt/sofa-workspaces` is unmounted.
- **Single CronJob + dedicated `SopsSecret` `RESTIC_PASSWORD` over VolSync `ReplicationSource`:** Avoids leaking `kflix-backups-s3` into `sofa-workspaces` and keeps Sofa's backup encryption key independent of production `kflix` backups.
- **Skip `.sofa-cloning` volumes, anchor `${abs}/services` exclude, and `backoffLimit: 0` + `--retry-lock 5m`:** Prevents backing up mid-clone volumes, protects `repos/*/services/`, and avoids stale-lock retry collisions.

**Assumed defaults:**
- **Schedule:** `30 4 * * *` UTC (04:30 UTC daily — clear of Postgres `03:00`, `sofa prepare` `03:00+`, VolSync `:00`, and monthly `raid-check` `04:00`).
- **Retention:** `14` daily, `4` weekly snapshots per workspace (`--group-by host,tags`).
- **Resources:** `requests: 100m / 256Mi`, `limits: 2Gi` (prevents `forget --prune` OOMs); stateless `1Gi` `/cache` + `256Mi` `/tmp` `emptyDir`s.
- **Image:** `restic/restic:0.20.0@sha256:<digest>` (auto-tracked by Renovate).

## Acceptance Criteria (Test Gate)

**`nat-e/klabs` CI checks:**
- [ ] `checks.yml` passes: `kustomize build k8s/components/sofa-backup`, `check-secrets.sh`, `check-rules.sh` (`promtool check rules`), `check-comments.sh` (`terraform/README.md` bullets < 50 words), and `check-sofa-backup.sh` (covering exit-10 `init`, exit-12 fail-fast, `unlock`, `pvc-*_sofa-workspaces_ws-*` allowlist skipping `prep-*`/symlinks/`.sofa-cloning`, trailing slash on `WORKSPACES_ROOT`, 0-volume success, anchored `${abs}/services` exclude, per-workspace loop isolation, skipping `forget --prune` on any failure, and `forget --keep-daily 14 --keep-weekly 4 --prune` on success).
- [ ] `plan.yml` shows only the addition of `kubernetes_secret_v1.s3_key["sofa-backup"]` in the `backups` unit (zero destroys/replaces).

**Live verification on `klabs-kflix-2770800`:**
- [ ] Argo CD syncs `sofa-backup` cleanly under `baseline` PSS, and OpenTofu populates `Secret/kflix-backups-s3` in `sofa-backup` (confirmed absent in `sofa` and `sofa-workspaces`).
- [ ] Manual trigger initializes `kflix-backups/sofa-workspaces`, verifies on-disk `stat -c '%u:%g %a'` (`1000:1000`, `0600` & `0000` files read cleanly), skips `prep-*`, excludes `services/`, `node_modules`, `target`, and `.cache`, preserves `repos/*/services/`, and exits `0`.
- [ ] **End-to-end delete & restore test (parent spec Reliability gate):** In a workspace with uncommitted changes, an untracked file, a `0600` file, and a Pi chat turn (plus a 0-repo life project note), run the backup job, sleep the workspace, delete its `PVC/ws-<id>`, follow **Restore Procedure (Scenario A)**, wake and attach: uncommitted changes, untracked files, `0600` file, life project notes, and Pi chat history (`pi --continue`) are all restored intact with UID `1000:1000` and XFS quota enforced.
- [ ] **Alerting & isolation checks:** `CiliumNetworkPolicy/sofa-backup` blocks egress to `kube-apiserver`, `kflix` Postgres, workspace pods, and non-Hetzner HTTPS (`https://example.com`) while permitting `fsn1.your-objectstorage.com:443`; Prometheus loads `SofaWorkspaceBackupFailed` and `SofaWorkspaceBackupTooOld` cleanly.

**High-risk areas (human diff check required):** `terraform/live/config.hcl` (`backups.namespaces`), `CiliumNetworkPolicy/sofa-backup` FQDN rules, `k8s/components/sofa-backup/volume.yaml` (`Retain` + no `fsGroup`), `cronjob.yaml` `CAP_DAC_OVERRIDE` + `readOnly: true` mount, and `backup.sh` exclude/prune logic.
