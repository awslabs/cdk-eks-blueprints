import { Construct } from "constructs";
import { merge } from "ts-deepmerge";
import { ClusterInfo, Values } from "../../spi";
import * as utils from "../../utils";
import { userLog } from "../../utils/log-utils";
import { HelmAddOn, HelmAddOnProps, HelmAddOnUserProps } from "../helm-addon";

/**
 * User provided options for the Kata Containers (kata-deploy) Helm chart.
 */
export interface KataAddOnProps extends HelmAddOnUserProps {
  /**
   * Create the namespace via CDK. Defaults to false because the chart installs into
   * `kube-system`, which always exists.
   * @default false
   */
  createNamespace?: boolean;

  /**
   * Node selector for the privileged kata-deploy DaemonSet (`nodeSelector`). Use this to
   * pin Kata installation to KVM-capable nodes (bare-metal `*.metal` or nested-virt
   * families such as `c8i`/`m8i`/`r8i`), e.g. `{ "node.kubernetes.io/instance-type": "c8i.metal-24xl" }`.
   */
  nodeSelector?: { [key: string]: string };

  /**
   * Tolerations for the kata-deploy DaemonSet (`tolerations`).
   */
  tolerations?: { [key: string]: unknown }[];

  /**
   * Create a default RuntimeClass named `kata` (`runtimeClasses.createDefault`).
   * @default false
   */
  createDefaultRuntimeClass?: boolean;

  /**
   * kata-deploy install model (`deploymentMode`). Since chart 4.3.0 upstream defaults to
   * `job`: a Helm hook dispatches one install Job per node that exists at install/upgrade
   * time. That mode fails the release if no eligible node appears within
   * `job.waitForNodesSeconds`, and it skips nodes that join later unless `job.reconcile` is
   * enabled. This addon defaults to `daemonset`, which installs Kata on every matching node
   * whenever it joins. That suits Karpenter-provisioned or autoscaled KVM nodes.
   * @default "daemonset"
   */
  deploymentMode?: "daemonset" | "job";
}

/**
 * Kata publishes kata-deploy as an OCI chart on GitHub Container Registry.
 * @see https://kata-containers.github.io/kata-containers/installation/
 */
const KATA_OCI_CHART = "oci://ghcr.io/kata-containers/kata-deploy-charts/kata-deploy";

const defaultProps: HelmAddOnProps & KataAddOnProps = {
  name: "kata-deploy",
  namespace: "kube-system",
  chart: "kata-deploy",
  version: "4.4.0",
  release: "kata-deploy",
  repository: KATA_OCI_CHART,
  createNamespace: false,
  createDefaultRuntimeClass: false,
  deploymentMode: "daemonset",
  values: {},
};

/**
 * Maps the addon's typed props onto Helm chart values.
 */
function populateValues(options: KataAddOnProps): Values {
  const values: Values = options.values ?? {};
  if (options.nodeSelector) {
    utils.setPath(values, "nodeSelector", options.nodeSelector);
  }
  if (options.tolerations) {
    utils.setPath(values, "tolerations", options.tolerations);
  }
  utils.setPath(values, "runtimeClasses.createDefault", options.createDefaultRuntimeClass ?? false);
  utils.setPath(values, "deploymentMode", options.deploymentMode ?? "daemonset");
  return values;
}

/**
 * Kata Containers addon.
 *
 * Installs Kata Containers via the official `kata-deploy` chart. A privileged DaemonSet
 * drops the Kata binaries onto each node, patches the host containerd configuration, and
 * creates RuntimeClasses (`kata-qemu-runtime-rs`, `kata-clh`, …). Pods opt into hardware-VM
 * isolation with `runtimeClassName: kata-qemu-runtime-rs`, the default shim since 4.x.
 * `kata-qemu` is the deprecated Go runtime. Since 4.3.0, Firecracker (`kata-fc`), TEE, NVIDIA
 * and remote shims are no longer in the default values. Enable them through `values.shims`. Use as the strong VM-isolation tier beneath
 * {@link AgentSandboxAddOn} for untrusted agent code.
 *
 * Node requirements (enforced/surfaced by this addon):
 *  - The default QEMU/Cloud-Hypervisor shims need `/dev/kvm`. On EC2 that means
 *    **bare-metal `*.metal` instances OR nested-virtualization families (`c8i`/`m8i`/`r8i`)**.
 *    Nested virtualization is off by default. Enable it at launch with CPU option
 *    `NestedVirtualization=enabled` in the launch template.
 *    Use {@link KataAddOnProps.nodeSelector} to pin the DaemonSet to those nodes.
 *  - **AL2023 only** — the DaemonSet drops binaries and edits host containerd, which is
 *    incompatible with Bottlerocket's immutable OS and with EKS Auto Mode's managed nodes.
 *    On Auto Mode, use AWS Nitro Sandboxes (`runtimeClassName: isolated-sandbox`: a hardware VM
 *    per pod, built in on 1.36+).
 *
 * @see https://kata-containers.github.io/kata-containers/installation/
 */
@utils.supportsALL
export class KataAddOn extends HelmAddOn {

  readonly options: KataAddOnProps;

  constructor(props?: KataAddOnProps) {
    super({ ...defaultProps, ...props });
    this.options = this.props as KataAddOnProps;
  }

  // kata-deploy's privileged DaemonSet drops binaries + edits host containerd, which the
  // managed nodes on EKS Auto Mode do not permit — a hard failure regardless of mode.
  @utils.conflictsWithAutoMode(utils.AutoModeConflictType.NOT_SUPPORTED)
  deploy(clusterInfo: ClusterInfo): Promise<Construct> {
    const cluster = clusterInfo.cluster;

    if (!this.options.nodeSelector) {
      userLog.warn(
        "KataAddOn: no nodeSelector set. Kata's default QEMU/Cloud-Hypervisor shims require "
        + "/dev/kvm, available only on bare-metal (*.metal) or nested-virtualization (c8i/m8i/r8i) "
        + "EC2 instances running AL2023. Pin the kata-deploy DaemonSet to those nodes via "
        + "nodeSelector/tolerations, and do not schedule it on Bottlerocket nodes.");
    }

    let values = populateValues(this.options);
    values = merge(values, this.props.values ?? {});

    const chart = this.addHelmChart(clusterInfo, values);

    if (this.options.createNamespace === true) {
      const namespace = utils.createNamespace(this.options.namespace!, cluster);
      chart.node.addDependency(namespace);
    }
    return Promise.resolve(chart);
  }
}
