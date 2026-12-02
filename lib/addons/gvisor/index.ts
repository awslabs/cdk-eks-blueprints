import { ClusterAddOn, ClusterInfo } from "../../spi";
import * as utils from "../../utils";
import { userLog } from "../../utils/log-utils";

/**
 * Default node-installer image. Only needs a shell; all work is done by chrooting into the
 * host (`/host`) and using the host's tooling (curl, tar, zstd, sha512sum, systemctl).
 */
const DEFAULT_INSTALLER_IMAGE = "public.ecr.aws/docker/library/busybox:1.37";

/**
 * Default gVisor point release (GitHub tag `release-20261123.2`). Pinned rather than `latest`
 * so every node, including nodes that join later, runs the same `runsc`.
 * @see https://gvisor.dev/docs/user_guide/install/
 */
const DEFAULT_GVISOR_RELEASE = "20261123.2";

/**
 * User provided options for the gVisor addon.
 */
export interface GvisorAddOnProps {
  /**
   * RuntimeClass name pods use to opt into gVisor (`runtimeClassName`).
   * @default "gvisor"
   */
  runtimeClassName?: string;

  /**
   * gVisor release to install runsc from. It is the path segment in
   * `https://storage.googleapis.com/gvisor/releases/release/<releaseChannel>/<arch>/`.
   * Accepts a point release (`yyyymmdd.rc`, e.g. `20261123.2`), a specific release
   * (`yyyymmdd`), or `latest`. With a pinned release, nodes running a different `runsc` are
   * reinstalled. `latest` is not reproducible and never upgrades an installed `runsc`.
   * @default "20261123.2"
   */
  releaseChannel?: string;

  /**
   * Node selector for the installer DaemonSet. Restrict gVisor installation to a subset of
   * nodes (e.g. a dedicated sandbox node group). `kubernetes.io/os: linux` is always added.
   */
  nodeSelector?: { [key: string]: string };

  /**
   * Tolerations for the installer DaemonSet.
   * @default [{ operator: "Exists" }] (tolerate every taint)
   */
  tolerations?: { [key: string]: unknown }[];

  /**
   * Namespace for the installer DaemonSet.
   * @default "gvisor-system"
   */
  namespace?: string;

  /**
   * Override the installer container image.
   * @default "public.ecr.aws/docker/library/busybox:1.37"
   */
  installerImage?: string;
}

const defaultProps: Required<Omit<GvisorAddOnProps, "nodeSelector" | "tolerations">> = {
  runtimeClassName: "gvisor",
  releaseChannel: DEFAULT_GVISOR_RELEASE,
  namespace: "gvisor-system",
  installerImage: DEFAULT_INSTALLER_IMAGE,
};

/**
 * Installer script. Runs in a privileged init container and chroots into the host mounted at
 * `/host`. It downloads runsc and the containerd shim, verifies the published SHA-512,
 * registers the `runsc` runtime in the host containerd config, and restarts containerd.
 * It is idempotent: it skips the download when the pinned release is already installed, and
 * skips the config edit when the runtime is already registered. Targets EKS-optimized AL2023
 * (containerd at `/etc/containerd/config.toml`, systemd).
 *
 * The runtime is written in the schema of the existing config. Config version 3 is what
 * nodeadm writes on AL2023 with containerd 2.x, and uses `plugins."io.containerd.cri.v1.runtime"`.
 * Version 2 (containerd 1.7) uses `plugins."io.containerd.grpc.v1.cri"`. A version-2 section
 * appended to a version-3 file is not applied.
 *
 * nodeadm rewrites `config.toml` at boot. After a reboot the DaemonSet pod restarts, and its
 * init container registers the runtime again.
 */
function installerScript(releaseChannel: string): string {
  return `set -euo pipefail
chroot /host /usr/bin/env bash -c '
set -euo pipefail
CHANNEL="${releaseChannel}"
ARCH=$(uname -m)
URL="https://storage.googleapis.com/gvisor/releases/release/\${CHANNEL}/\${ARCH}"
BIN=/usr/local/bin
need_install=1
if command -v runsc >/dev/null 2>&1; then
  if [ "\${CHANNEL}" = "latest" ] || runsc --version 2>/dev/null | grep -q "release-\${CHANNEL}"; then
    need_install=0
  fi
fi
if [ "\${need_install}" = "1" ]; then
  echo "Installing runsc + containerd-shim-runsc-v1 \${CHANNEL} for \${ARCH}"
  command -v zstd >/dev/null 2>&1 || dnf install -y zstd
  tmp=$(mktemp -d)
  cd "$tmp"
  curl -fsSL "\${URL}/gvisor.tar.zstd" -o gvisor.tar.zstd
  curl -fsSL "\${URL}/gvisor.tar.zstd.sha512" -o gvisor.tar.zstd.sha512
  sha512sum -c gvisor.tar.zstd.sha512
  tar -I zstd -xf gvisor.tar.zstd runsc containerd-shim-runsc-v1
  install -m 0755 runsc "\${BIN}/runsc"
  install -m 0755 containerd-shim-runsc-v1 "\${BIN}/containerd-shim-runsc-v1"
  cd / && rm -rf "$tmp"
fi
CONFIG=/etc/containerd/config.toml
if ! grep -q "containerd.runtimes.runsc" "$CONFIG"; then
  if grep -Eq "^[[:space:]]*version[[:space:]]*=[[:space:]]*3" "$CONFIG"; then
    CRI_PLUGIN="io.containerd.cri.v1.runtime"
  else
    CRI_PLUGIN="io.containerd.grpc.v1.cri"
  fi
  echo "Registering runsc runtime under \${CRI_PLUGIN} in $CONFIG"
  printf "\\n[plugins.\\"%s\\".containerd.runtimes.runsc]\\n  runtime_type = \\"io.containerd.runsc.v1\\"\\n" "\${CRI_PLUGIN}" >> "$CONFIG"
  systemctl restart containerd
fi
echo "gVisor installed."
'`;
}

/**
 * gVisor addon.
 *
 * Installs the gVisor (`runsc`) sandbox runtime on nodes and creates a `gvisor`
 * RuntimeClass (`handler: runsc`). Pods opt into userspace-kernel isolation with
 * `runtimeClassName: gvisor`. gVisor's default `systrap` platform needs no hardware
 * virtualization, so this is the only strong sandbox that runs on ordinary EC2 nodes. That
 * makes it the sensible default runtime beneath {@link AgentSandboxAddOn}.
 *
 * gVisor ships no official Helm chart, operator, or DaemonSet. Its Kubernetes guidance covers
 * GKE Sandbox, the minikube addon, and manual containerd setup. So this addon applies a
 * node-installer DaemonSet that drops the binaries and edits host containerd, plus the
 * RuntimeClass. The privileged work runs in an init container. The long-running container
 * that keeps the pod Ready is unprivileged and gets no service account token.
 *
 * Node requirements:
 *  - **AL2023 only.** The installer edits host containerd and drops binaries. That is
 *    incompatible with Bottlerocket's immutable OS and with EKS Auto Mode's managed nodes. On
 *    Auto Mode, use AWS Nitro Sandboxes (`runtimeClassName: isolated-sandbox`, built in on 1.36+).
 *  - Runs on any Nitro EC2 instance. No `*.metal` or nested virtualization needed.
 *  - Supports containerd 2.x (config version 3) and containerd 1.7 (config version 2).
 *  - Nodes need egress to `storage.googleapis.com` to download `runsc`.
 *
 * @see https://gvisor.dev/docs/user_guide/containerd/quick_start/
 * @see https://gvisor.dev/docs/user_guide/install/
 */
@utils.supportsALL
export class GvisorAddOn implements ClusterAddOn {

  readonly options: GvisorAddOnProps;

  constructor(props?: GvisorAddOnProps) {
    this.options = { ...defaultProps, ...props };
  }

  // The installer edits host containerd + drops binaries, which the managed nodes on EKS
  // Auto Mode do not permit — a hard failure regardless of mode.
  @utils.conflictsWithAutoMode(utils.AutoModeConflictType.NOT_SUPPORTED)
  deploy(clusterInfo: ClusterInfo): void {
    const cluster = clusterInfo.cluster;
    const namespace = this.options.namespace!;
    const runtimeClassName = this.options.runtimeClassName!;

    userLog.warn(
      "GvisorAddOn: installs runsc by dropping binaries and editing host containerd on "
      + "EKS-optimized AL2023 nodes. It is incompatible with Bottlerocket and EKS Auto Mode. "
      + "Restrict it to intended nodes with nodeSelector/tolerations.");

    // Namespace for the installer DaemonSet.
    const ns = utils.createNamespace(namespace, cluster);

    // RuntimeClass pods reference with `runtimeClassName: gvisor`.
    const runtimeClass = cluster.addManifest("gvisor-runtimeclass", {
      apiVersion: "node.k8s.io/v1",
      kind: "RuntimeClass",
      metadata: { name: runtimeClassName },
      handler: "runsc",
    });

    // hostPID lets `systemctl` in the chroot see the host's PID 1. Without it, systemctl
    // detects a chroot and ignores `restart`.
    const podSpec: Record<string, any> = {
      hostPID: true,
      automountServiceAccountToken: false,
      priorityClassName: "system-node-critical",
      initContainers: [{
        name: "installer",
        image: this.options.installerImage,
        securityContext: { privileged: true },
        command: ["/bin/sh", "-c", installerScript(this.options.releaseChannel!)],
        volumeMounts: [{ name: "host", mountPath: "/host" }],
      }],
      // Keeps the pod Ready after the install. Removing the pod does NOT uninstall runsc.
      containers: [{
        name: "pause",
        image: this.options.installerImage,
        command: ["/bin/sh", "-c", "while true; do sleep 3600; done"],
        securityContext: {
          runAsNonRoot: true,
          runAsUser: 65534,
          allowPrivilegeEscalation: false,
          readOnlyRootFilesystem: true,
          capabilities: { drop: ["ALL"] },
        },
        resources: { requests: { cpu: "1m", memory: "8Mi" }, limits: { memory: "16Mi" } },
      }],
      volumes: [{ name: "host", hostPath: { path: "/" } }],
      tolerations: this.options.tolerations ?? [{ operator: "Exists" }],
      nodeSelector: { "kubernetes.io/os": "linux", ...this.options.nodeSelector },
    };

    const daemonset = cluster.addManifest("gvisor-installer", {
      apiVersion: "apps/v1",
      kind: "DaemonSet",
      metadata: { name: "gvisor-installer", namespace },
      spec: {
        selector: { matchLabels: { app: "gvisor-installer" } },
        template: {
          metadata: { labels: { app: "gvisor-installer" } },
          spec: podSpec,
        },
      },
    });

    daemonset.node.addDependency(ns);
    daemonset.node.addDependency(runtimeClass);
  }
}
