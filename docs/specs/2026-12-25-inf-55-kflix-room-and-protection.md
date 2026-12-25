# Make room on the kflix server and protect its production apps

**Status:** Approved  
**Date:** 2026-12-25  
**Ticket:** [INF-55](https://linear.app/kotor/issue/INF-55/make-room-on-the-kflix-server-and-protect-its-production-apps)

## Goal & Outcome

Free the ~25 GiB of RAM held by `kflix-llm` on `klabs-kflix-2770800` (64 GiB total) so Sofa workspaces have headroom, and put memory, scheduling, and disk guardrails in place so a misbehaving workspace can never starve or take down production Watch Club, Postgres, or Frigate. All changes live in `nat-e/klabs` and ship through the existing GitOps and OpenTofu CI pipelines.

## Scope & Non-Goals

- **In scope (`nat-e/klabs`):**
  - Remove `kflix-llm` (Argo CD app, component manifests, and README mention), plus document the one-time post-merge cleanup of its `Retain`-policy `llm-models` PV (~35 GB on NVMe).
  - Protect `kflix-postgres` (`k8s/components/kflix-postgres/cluster.yaml` and `object_store.yaml`) so `postgres-1` and its `barman-cloud` sidecar leave `BestEffort` QoS (`oom_score_adj: 1000`).
  - Add the lowest-priority `PriorityClass` (`sofa-workspace`) for Sofa workspace pods.
  - Expose an executable, quota-capable directory on `/var` (`EPHEMERAL`, 200 GiB XFS with `prjquota`, `exec`, `reflink=1`, `projid32bit=1`) via Talos config, and add the `sofa-workspace` `StorageClass` (`Delete` reclaim policy, hard per-PVC XFS project quotas) backed by a dedicated `local-path-provisioner` instance and a minimal `xfsprogs-extra` helper image.
- **Out of scope:**
  - Sofa control plane, workspace namespace, network policies, workspace pods, and Sofa's Postgres database (INF-57 and later).
  - Changing existing production apps' `local-path` StorageClass (`/var/mnt/local-path-provisioner`), memory requests of other kflix apps, or VolSync backups.

## Architecture & Boundaries

Each concern stays isolated so production storage and apps remain untouched while Sofa gets strict resource ceilings.

```mermaid
flowchart TB
  subgraph host ["klabs-kflix-2770800 (Talos v1.14.5, 64 GiB RAM)"]
    subgraph nvme_var ["/var — EPHEMERAL (/dev/dm-1, 200 GiB XFS: prjquota, exec, reflink)"]
      SOFA_DIR["/var/mnt/sofa-workspaces\n(UserVolumeConfig: directory, secure: false)"]
    end
    subgraph nvme_apps ["/var/mnt/local-path-provisioner (/dev/md127p6, XFS: noexec, noquota)"]
      PG_VOL["Postgres & kflix app PVCs"]
    end

    subgraph prod ["Production pods (priority 0)"]
      PG["postgres-1 + barman sidecar\nGuaranteed QoS (4Gi / 256Mi, oom_score_adj -997)"]
      WC["watch-club, frigate, *arr"]
    end
    subgraph ws ["Future Sofa pods (INF-57)"]
      WSP["workspace pods\nPriorityClass: sofa-workspace (-1000)\nlow mem req + hard pod limit"]
    end
  end

  subgraph prov ["local-path-storage namespace (privileged PSS)"]
    LPP["local-path-provisioner (existing)\nSC: local-path (Retain, unprivileged busybox)"]
    SWP["sofa-workspace-provisioner (new)\nSC: sofa-workspace (Delete, xfs-quota helper)"]
  end

  LPP -->|"hostPath PV"| PG_VOL
  SWP -->|"local PV + XFS prjquota"| SOFA_DIR
  PG --> PG_VOL
  WSP --> SOFA_DIR
```

| Domain / Repo path (`nat-e/klabs`) | Owns | Boundary / Must not |
| --- | --- | --- |
| `k8s/apps/kflix-llm.yaml`, `k8s/components/kflix-llm/` | Removed in full | Leave no dangling refs (`terraform/README.md` updated) |
| `k8s/components/kflix-postgres/cluster.yaml`, `object_store.yaml` | Postgres `Cluster` + `barman-cloud` sidecar resource protection | Must protect both containers so the pod reaches target QoS |
| `k8s/components/kflix-foundation/priority_class.yaml` | Cluster-scoped `PriorityClass` `sofa-workspace` | Must not set `globalDefault: true` or allow preemption |
| `terraform/catalog/modules/cluster/kflix_server.tf` | Talos `UserVolumeConfig` `sofa-workspaces` (`volumeType: directory`, `mount.secure: false`) | Must not partition, format, wipe, or reboot the server |
| `k8s/apps/sofa-storage.yaml`, `k8s/components/sofa-storage/` | `sofa-workspace` `StorageClass` + dedicated `local-path-provisioner` (`v0.0.39`) with XFS quota `setup`/`teardown` | Must not touch the existing `local-path` provisioner or recreate `Namespace/local-path-storage` |
| `images/xfs-quota/`, `.github/workflows/xfs-quota-image.yml`, `renovate.json` | Minimal Alpine image with `xfsprogs-extra` (`ghcr.io/nat-e/xfs-quota`) | No runtime `apk add` during PVC setup/teardown |

## Interfaces & Resource Specifications

### 1. Remove `kflix-llm`

- Delete `k8s/apps/kflix-llm.yaml` and `k8s/components/kflix-llm/`.
- Update `terraform/README.md:23` (`No public name` bullet) to remove `llm`.
- **Post-merge manual cleanup** (requires user approval per `klabs/AGENTS.md`): Argo CD's `resources-finalizer` deletes the Deployment, Service, NetworkPolicy, ConfigMap, and PVC `kflix/llm-models`, freeing ~24.6 GiB RAM immediately. Because `local-path` uses `reclaimPolicy: Retain`, PV `pvc-71c55a08-4867-4205-b659-de62f1a75b36` moves to `Released` and ~35.2 GB remains at `/var/mnt/local-path-provisioner/kflix/llm-models/`. Delete the Released PV and remove that host directory once verified.

### 2. Protect `kflix-postgres` (`k8s/components/kflix-postgres/`)

`kflix-postgres` hosts 6 apps (11 databases in `databases.yaml`) and will also host Sofa's control-plane database. Today `postgres-1` runs `BestEffort` (`oom_score_adj: 1000`, using `1.18 GiB` current / `1.45 GiB` peak with default `shared_buffers: 128MB`), and its `barman-cloud` sidecar (`object_store.yaml:31-42`) has no `resources`.

Set **`Guaranteed` QoS** (`oom_score_adj: -997`) on both containers:
- `cluster.yaml`: `spec.resources: { requests: { cpu: "4", memory: 4Gi }, limits: { cpu: "4", memory: 4Gi } }`
- `object_store.yaml` (`spec.instanceSidecarConfiguration.resources`): `{ requests: { cpu: 500m, memory: 256Mi }, limits: { cpu: 500m, memory: 256Mi } }`

Why `Guaranteed` over `Burstable 2Gi`: on 64 GiB RAM, `Burstable 2Gi` only lowers `oom_score_adj` from `1000` to `969` (24 points / ~1.54 GiB RSS below a workspace requesting `512Mi`). Kernel OOM ignores `PriorityClass`, so a fast spike could still kill Postgres before kubelet's eviction loop runs. `Guaranteed` puts Postgres at `-997`, and cgroup v2 reclaims page cache before OOM-killing (`4Gi` is ~2.8x observed peak).
- Single instance (`instances: 1`, default CNPG `primaryUpdateMethod: restart`): applying this triggers one brief (~10–15s) Postgres restart.

### 3. Lowest-priority `PriorityClass` (`k8s/components/kflix-foundation/priority_class.yaml`)

Registered in `k8s/components/kflix-foundation/kustomization.yaml`:

```yaml
apiVersion: scheduling.k8s.io/v1
kind: PriorityClass
metadata:
  name: sofa-workspace
value: -1000
globalDefault: false
preemptionPolicy: Never
description: Lowest priority for Sofa workspace pods; evicted first and never preempts other pods.
```

- All production kflix pods have default priority `0`; `sofa-workspace` (`-1000`) is strictly lower.
- `preemptionPolicy: Never` ensures a pending workspace never evicts a running pod. Production pods (`0`) can preempt workspaces (`-1000`) if scheduling room is tight, and kubelet memory-pressure eviction evicts `-1000` pods before any `0` pod.

### 4. Host directory on `/var` (`terraform/catalog/modules/cluster/kflix_server.tf`)

Append one Talos v1.14 multi-doc entry to `kflix_server_config_patches`:

```hcl
{
  apiVersion = "v1alpha1"
  kind       = "UserVolumeConfig"
  name       = "sofa-workspaces"
  volumeType = "directory"
  mount = {
    secure = false
  }
}
```

- Verified against Talos `v1.14.5` (`pkg/machinery/config/types/block/user_volume_config.go`): `volumeType: directory` creates `/var/mnt/sofa-workspaces` on `EPHEMERAL` (`/dev/dm-1`) and bind-mounts it at `/var/mnt/sofa-workspaces` without partitioning or formatting.
- `mount.secure = false` is **required**: `UserMountSpec.Secure()` defaults to `true`, which sets `MS_NOEXEC` and would block running binaries/scripts in workspaces.
- Applies live via `talos_machine_configuration_apply` without rebooting or restarting kubelet: `/var/mnt` is mounted `master:24` in kubelet's mount namespace, so the new bind mount propagates into kubelet immediately and appears as an XFS mountpoint in `/proc/mounts`.

### 5. `sofa-workspace` `StorageClass` & Provisioner (`k8s/components/sofa-storage/`)

Argo CD app `k8s/apps/sofa-storage.yaml` deploys plain Kustomize manifests into the existing `local-path-storage` namespace (already owned by `k8s/apps/local-path-provisioner.yaml` with `pod-security.kubernetes.io/enforce: privileged`; `sofa-storage` must **not** recreate `Namespace/local-path-storage`).

| Resource | Specification |
| --- | --- |
| `StorageClass` `sofa-workspace` | `provisioner: cluster.local/sofa-workspace-provisioner`, `reclaimPolicy: Delete`, `volumeBindingMode: WaitForFirstConsumer`, `allowVolumeExpansion: false`, annotation `defaultVolumeType: "local"`, `allowedTopologies`: `nodepool in [kflix]`. Default flat `pathPattern` (`pvc-<uid>_<ns>_<name>`) so `dirname "$VOL_DIR"` is `/var/mnt/sofa-workspaces`. |
| `Deployment` `sofa-workspace-provisioner` | Image `docker.io/rancher/local-path-provisioner:v0.0.39` (auto-tracked by Renovate's `kubernetes` manager). Env: `POD_NAMESPACE` (`fieldRef: metadata.namespace`). Args: `start --config /etc/config/config.json --helper-pod-file /etc/config/helperPod.yaml --configmap-name sofa-workspace-provisioner-scripts --provisioner-name cluster.local/sofa-workspace-provisioner --service-account-name sofa-workspace-provisioner --allow-unsafe-helper-pod-template`. Runs on control plane (no kflix taint needed). |
| `ConfigMap` `sofa-workspace-provisioner-config` | Generated with Kustomize hash suffix from standalone files `config.json` (`nodePathMap`: `/var/mnt/sofa-workspaces`) and `helperPod.yaml`. `helperPod.yaml` MUST name its container `helper-pod` (required by `provisioner.go:778`), use `image: ghcr.io/nat-e/xfs-quota:<xfsprogs-ver>-<build>` (e.g. `7.0.1-r0-1`), and tolerate `dedicated=kflix:NoSchedule`, `node.kubernetes.io/disk-pressure:NoSchedule`, and `node.kubernetes.io/memory-pressure:NoSchedule`. |
| Helper pod security (`helperPod.yaml`) | **Try minimal privilege first:** `securityContext.capabilities: { drop: [ALL], add: [SYS_ADMIN, DAC_OVERRIDE, FOWNER] }` + `hostPath` `/dev` mounted `readOnly: true` (keeps cgroup device deny list intact so `/dev/md126` 60 TB RAID5 cannot be opened). Fall back to `privileged: true` (dropping the `/dev` hostPath if `oci.WithHostDevices` exposes `/dev/dm-1`) only if Talos containerd blocks `quotactl(2)` without it. |
| `ConfigMap` `sofa-workspace-provisioner-scripts` | Generated with `disableNameSuffixHash: true` from standalone `setup` and `teardown` scripts (mounted directly by helper pods via `--configmap-name`). |
| RBAC (`rbac.yaml`) | `ServiceAccount` `sofa-workspace-provisioner`. Namespaced `Role`/`RoleBinding` in `local-path-storage`: `pods` (`get, list, watch, create, delete`), `pods/log` (`get`), `configmaps` (`get, list, watch`). `ClusterRole`/`ClusterRoleBinding`: `nodes` (`get, list, watch`), `storageclasses` (`get, list, watch`), `persistentvolumeclaims` (`get, list, watch, update`), `persistentvolumes` (`get, list, watch, create, delete, patch, update`), `events` (`create, patch, update`). |
| Helper image `images/xfs-quota/` | `FROM alpine:3.24.3` + `RUN apk add --no-cache "xfsprogs-extra=${XFSPROGS_VERSION}"` (`7.0.1-r0`; Alpine puts `xfs_io` and `xfs_quota` in `xfsprogs-extra`). Built by `.github/workflows/xfs-quota-image.yml` reading the pinned tag from standalone `k8s/components/sofa-storage/helperPod.yaml` with `yq` (same pattern as `sftp-image.yml`; excluded in `renovate.json`). |

#### Stateless XFS Project Quota Lifecycle

```mermaid
sequenceDiagram
  participant PVC as Workspace PVC
  participant P as sofa-workspace-provisioner
  participant H as helper-pod (xfs-quota, on kflix)
  participant XFS as /dev/dm-1 (/var/mnt/sofa-workspaces)

  PVC->>P: Claim requested (size = VOL_SIZE_BYTES)
  P->>H: Run /script/setup (VOL_DIR, VOL_SIZE_BYTES)
  H->>XFS: Verify MOUNT_ROOT in /proc/mounts: xfs, prjquota, NOT noexec
  H->>H: Assert VOL_SIZE_BYTES >= 1048576 (1 MiB)
  H->>XFS: mkdir -m 0777 -p VOL_DIR
  H->>H: PROJ_ID = 100000000 + inode(VOL_DIR)
  H->>XFS: xfs_io -c "chproj PROJ_ID" -c "chattr +P" VOL_DIR
  H->>XFS: xfs_quota -x -c "limit -p bhard=VOL_SIZE_BYTES PROJ_ID" MOUNT_ROOT
  H->>XFS: Read back lsproj == PROJ_ID and report bhard > 0
  H-->>P: Exit 0 (any mismatch aborts provisioning)
  P->>PVC: Create local PV (ReclaimPolicy: Delete)

  Note over PVC,XFS: On PVC deletion:
  PVC->>P: PV Released (Delete)
  P->>H: Run /script/teardown (VOL_DIR)
  H->>H: Validate VOL_DIR (direct pvc-* child of MOUNT_ROOT, not symlink)
  H->>XFS: If VOL_DIR absent -> exit 0 (idempotent retry)
  H->>XFS: Read PROJ_ID via xfs_io -c lsproj VOL_DIR (>= 100000001)
  H->>XFS: xfs_quota -x -c "limit -p bhard=0 PROJ_ID" MOUNT_ROOT
  H->>XFS: rm -rf -- VOL_DIR
  H-->>P: Exit 0
```

- **Fail-closed (`set -eu` + read-back verification):** `setup` checks `/proc/mounts` for exact mountpoint `$2 == MOUNT_ROOT`, `$3 == "xfs"`, `(^|,)prjquota(,|$)`, and `!(^|,)noexec(,|$)`, requires `VOL_SIZE_BYTES >= 1048576` (avoids rounding to `0`/unlimited), requires `100000001 <= PROJ_ID <= 2147483647`, and **reads back** both `xfs_io -c lsproj "$VOL_DIR"` (`== $PROJ_ID`) and `xfs_quota -x -c "report -p -b -N -L $PROJ_ID -U $PROJ_ID" "$MOUNT_ROOT"` (`bhard > 0`) before exiting `0` (because `xfs_quota` can print an error and still exit `0`). No workspace volume can ever provision without a verified hard quota.
- **Disjoint, collision-free project IDs:** Talos kubelet runs with `enableFSQuotaMonitoring: true`, which allocates XFS project IDs upward from `FirstQuota = 1,048,577` (Kubernetes v1.35 `fsquota`). On 200 GiB XFS v5 (`isize=512`, `bsize=4096`), `ino = (agno << (agblklog + inopblog)) | agino` reaches `<= 507,510,783` with 4 AGs (`< 8.39e8` worst-case AG rounding). Using `100,000,000 + inode` stays ~99M above kubelet's range, stays well inside signed 32-bit (`<= 2,147,483,647`) even if `EPHEMERAL` grows up to ~1 TiB, needs no `/etc/projects` file on immutable Talos, and is kernel-unique across all live directories with zero locking.
- **Safe, idempotent teardown:** `teardown` validates `VOL_DIR` is non-empty, `[ "$(dirname "$VOL_DIR")" = "$MOUNT_ROOT" ]`, `[ "$VOL_DIR" != "$MOUNT_ROOT" ]`, basename matches `pvc-*`, and `[ ! -L "$VOL_DIR" ]`. If `[ ! -e "$VOL_DIR" ]`, it exits `0` cleanly (idempotent retry after a killed pod). Otherwise it reads `PROJ_ID`, refuses any `PROJ_ID < 100000001`, clears `bhard=0`, and runs `rm -rf -- "$VOL_DIR"`.
- **Reflinks preserved:** Prepared-copy PVCs and workspace PVCs both provision under `/var/mnt/sofa-workspaces` on `/dev/dm-1` as `local` PVs (`ReadWriteOnce` allows multiple pods on the single `kflix` node to mount a prepared copy `readOnly: true` while reflinking into their RW PVCs, verified in INF-49 & INF-50).

## Key Decisions & Assumed Defaults

**Decisions:**
- **Dedicated `sofa-workspace-provisioner` (plain Kustomize) over extending `local-path-provisioner` (Helm):** Sharing one provisioner would force `--allow-unsafe-helper-pod-template` and elevated helper-pod caps on production `local-path` PVCs, require path branching in scripts, and require patching upstream Helm templates that lack helper-pod `securityContext`/`volumes` fields.
- **Talos `UserVolumeConfig` (`volumeType: directory`, `mount.secure: false`) over `KubeletConfig.extraMounts`:** Applies live with no kubelet restart or reboot, creates the host directory automatically, exposes an XFS mountpoint directly in `/proc/mounts`, and matches existing `UserVolumeConfig`/`ExistingVolumeConfig` entries in `kflix_server.tf`.
- **Stateless `100,000,000 + inode` project IDs over `/etc/projects`:** Works on immutable Talos, race-free under concurrent PVC creates, kernel-guaranteed unique among live volumes, and disjoint from kubelet's `1,048,577+` `fsquota` range.
- **Tiny `klabs/images/xfs-quota/` GHCR image over runtime `apk add`:** Fast (~1s), offline-capable after first pull, and follows `klabs`'s established `images/sftp/` + `sftp-image.yml` pattern.
- **`defaultVolumeType: local` over `hostPath`:** Kubelet verifies the directory already exists (never silently creates a quota-less directory if unmounted) and supports multi-pod RWO read-only mounts on the single `kflix` node (same as `kflix-foundation/data_volumes.yaml`).

**Assumed defaults:**
- **`kflix-postgres` QoS:** `Guaranteed` (`4Gi`/`4Gi` + `4`/`4` CPU on Postgres; `256Mi`/`256Mi` + `500m`/`500m` CPU on `barman-cloud` sidecar) for `oom_score_adj: -997`.
- **Reuse `local-path-storage` namespace for `sofa-workspace-provisioner`:** Avoids creating a second `privileged` PodSecurity namespace.
- **`PriorityClass` `sofa-workspace` placed in `k8s/components/kflix-foundation/`:** Cluster-scoped server foundation resource, cleanly decoupled from storage provisioning and available before the `sofa` app exists.
- **`allowVolumeExpansion: false` on `sofa-workspace`:** Honest about capability (`local-path-provisioner` does not re-run `setup` on PVC resize).

## Acceptance Criteria (Test Gate)

**Pre-merge (PR checks & unit tests):**
- [ ] **CI passes cleanly** on the `klabs` PR: `checks.yml` (`tofu fmt`, `tflint`, `kustomize build` for all components, `check-comments.sh`) and `plan.yml` (OpenTofu plan shows only an in-place `talos_machine_configuration_apply` update on `kflix` — zero destroy/replace).
- [ ] **Script guard unit tests pass:** Mocked `setup`/`teardown` tests confirm fail-closed behavior on missing `prjquota`, `noexec` mount, `VOL_SIZE_BYTES < 1 MiB`, `xfs_quota` silent failure (`bhard == 0` read-back), unsafe `VOL_DIR` (`..`, symlink, non-`pvc-*`, `$MOUNT_ROOT`), `PROJ_ID < 100000001`, and idempotent teardown when `VOL_DIR` is already absent.

**Post-merge bootstrap (required before E2E storage test):**
- [ ] **`xfs-quota-image.yml` succeeds** on `main` and the new `ghcr.io/nat-e/xfs-quota` package is marked **public** on GitHub (or cluster pull secret configured).
- [ ] **`kflix-llm` removed:** Argo CD prunes `kflix-llm`, pod `kflix/llm-*` is gone, ~24+ GiB RAM is reclaimed on `klabs-kflix-2770800`, and no `llm` references remain in `klabs`. After user approval, delete the Released `llm-models` PV and its ~35.2 GB host folder.

**Post-merge verification on `klabs-kflix-2770800`:**
- [ ] **`kflix-postgres` protected:** `postgres-1` runs with the chosen QoS (`Guaranteed`, `oom_score_adj: -997` under Option A), both `postgres` and `barman-cloud` containers have their configured resources, and Watch Club remains healthy.
- [ ] **`PriorityClass` live:** `kubectl get priorityclass sofa-workspace` reports `value: -1000`, `globalDefault: false`, `preemptionPolicy: Never`.
- [ ] **Host mount live without reboot:** `/var/mnt/sofa-workspaces` is mounted on `/dev/dm-1` (`xfs`, `rw`, `prjquota`, no `noexec`) on the host and visible `rw` inside kubelet; `klabs-kflix-2770800` uptime confirms no reboot occurred.
- [ ] **End-to-end quota, exec, reflink, isolation, priority, and delete:** Create three throwaway `sofa-workspace` PVCs (`256Mi` each: `ws-a`, `ws-b`, `prepared`) and two unprivileged (`UID 1000`, `restricted` PSS, `priorityClassName: sofa-workspace`) test pods on `kflix`:
  - Populate a 50 MiB file in `prepared`, then mount `prepared` `readOnly: true` into **both** Pod A and Pod B simultaneously alongside their respective RW PVCs (`ws-a`, `ws-b`).
  - Both Pod A and Pod B run `cp --reflink=always` from `prepared` into their RW PVC cleanly (`SHARED` extents, logical size charged to quota).
  - Pod A executes a script/binary from its volume and hits immediate `No space left on device` at 256 MiB (`df -h` shows 256M cap).
  - While Pod A is 100% full, Pod B writes cleanly and `postgres-1` continues serving queries.
  - Deleting test pods and PVCs removes their PVs, deletes their directories under `/var/mnt/sofa-workspaces/`, and clears their XFS project quotas (`bhard=0`).

**High-risk areas (human diff check required):** `terraform/catalog/modules/cluster/kflix_server.tf` (bare-metal Talos machine config patch — verify plan has zero replace/destroy), `k8s/components/kflix-postgres/{cluster,object_store}.yaml` (single-instance production database), `k8s/components/sofa-storage/` helper pod capabilities and `rm -rf` teardown script.
