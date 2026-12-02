import { Construct } from "constructs";
import * as semver from "semver";
import { ClusterInfo, ClusterPostDeploy, DraValidationMode, Team, Values } from "../../spi";
import * as utils from "../../utils";
import { userLog } from "../../utils/log-utils";
import { HelmAddOn, HelmAddOnProps, HelmAddOnUserProps } from "../helm-addon";
import { KarpenterDraDriver, karpenterDraCoverageWarning } from "../karpenter/dra";

/**
 * Minimum Amazon EKS Kubernetes version supported by the EFA DRA driver (DRANET).
 * @see https://docs.aws.amazon.com/eks/latest/userguide/device-management-efa.html
 */
const MIN_K8S_VERSION = "1.34.0";

/**
 * User provided options for the EFA DRA driver (DRANET) Helm chart.
 */
export interface DranetAddOnProps extends HelmAddOnUserProps {
  /**
   * Create the namespace via CDK. Defaults to false because the driver installs
   * into `kube-system`, which always exists.
   * @default false
   */
  createNamespace?: boolean;

  /**
   * Pod tolerations for the driver DaemonSet. Commonly used to tolerate
   * accelerator taints so the driver runs on GPU nodes such as P6e-GB200, e.g.
   * `[{ key: "nvidia.com/gpu", operator: "Exists", effect: "NoSchedule" }]`.
   */
  tolerations?: { [key: string]: unknown }[];

  /**
   * Whether the chart should create the EFA DeviceClass so EFA devices are
   * schedulable via DRA (`deviceClass.create`). Disable if you manage the
   * DeviceClass yourself.
   * @default true
   */
  createDeviceClass?: boolean;

  /**
   * Name of the EFA DeviceClass to create (`deviceClass.name`).
   * @default "efa.networking.k8s.aws"
   */
  deviceClassName?: string;

  /**
   * How to react to compatibility guardrail violations.
   * @default DraValidationMode.ERROR
   */
  validationMode?: DraValidationMode;
}

/**
 * Maps the addon's typed props onto Helm chart values, starting from any
 * generic `values` overrides the user supplied.
 */
function populateValues(options: DranetAddOnProps): Values {
  const values: Values = options.values ?? {};
  utils.setPath(values, "deviceClass.create", options.createDeviceClass ?? true);
  if (options.deviceClassName) {
    utils.setPath(values, "deviceClass.name", options.deviceClassName);
  }
  if (options.tolerations) {
    utils.setPath(values, "tolerations", options.tolerations);
  }
  return values;
}

/**
 * Default props used when creating the Helm chart.
 * DRANET is published in the classic EKS Helm chart repository (aws/eks-charts).
 */
const defaultProps: HelmAddOnProps & DranetAddOnProps = {
  name: "aws-dranet-addon",
  namespace: "kube-system",
  chart: "aws-dranet",
  version: "1.0.3",
  release: "aws-dranet",
  repository: "https://aws.github.io/eks-charts",
  createNamespace: false,
  createDeviceClass: true,
  validationMode: DraValidationMode.ERROR,
  values: {},
};

/**
 * EFA DRA driver (DRANET).
 *
 * Installs the AWS EFA Dynamic Resource Allocation (DRA) driver, built on the
 * upstream DRANET project. It runs as a DaemonSet, auto-discovers EFA devices via
 * IMDS, and advertises them as `resource.k8s.io` devices (driver `dra.net`,
 * DeviceClass `efa.networking.k8s.aws`) — enabling topology-aware EFA/GPU/Neuron
 * alignment instead of the integer `vpc.amazonaws.com/efa` extended-resource model.
 * Each EFA device is still allocated to one Pod at a time (no cross-Pod sharing).
 *
 * Guardrails enforced (see {@link DraValidationMode}):
 *  - Kubernetes must be >= 1.34 (AWS requirement).
 *  - Must NOT be co-scheduled with the EFA device plugin on the same node
 *    (silent device oversubscription) — hard conflict via decorator.
 *  - Karpenter: dynamic (scale-from-zero) EFA DRA provisioning needs KarpenterV1AddOn
 *    >= 1.15 with `dra: { efa: true }` (Alpha). Otherwise only static capacity is used, and a
 *    warning is logged.
 *  - Not supported on EKS Auto Mode (hard failure via decorator). Auto Mode 1.36+ ships its
 *    own built-in EFA DRA driver; you only create the DeviceClass.
 *
 * When used with Karpenter dynamic provisioning on GPU nodes, tolerate the GPU taint via
 * `tolerations` and leave the EC2NodeClass `networkInterfaces` unset.
 *
 * @see https://docs.aws.amazon.com/eks/latest/userguide/device-management-efa.html
 */
@utils.supportsALL
export class DranetAddOn extends HelmAddOn implements ClusterPostDeploy {

  readonly options: DranetAddOnProps;

  constructor(props?: DranetAddOnProps) {
    super({ ...defaultProps, ...props });
    this.options = this.props as DranetAddOnProps;
  }

  // Hard collision: the EFA device plugin and the EFA DRA driver cannot manage the
  // same EFA devices on one node (silent oversubscription), so a co-scheduled EFA
  // device plugin addon is fatal rather than a mode-driven warning. Auto Mode does
  // not support the DRA driver at all.
  @utils.conflictsWith("EfaDevicePluginAddOn")
  @utils.conflictsWithAutoMode(utils.AutoModeConflictType.NOT_SUPPORTED)
  deploy(clusterInfo: ClusterInfo): Promise<Construct> {
    const cluster = clusterInfo.cluster;

    const values: Values = populateValues(this.options);

    this.validate(clusterInfo);

    const chart = this.addHelmChart(clusterInfo, values);

    if (this.options.createNamespace === true) {
      const namespace = utils.createNamespace(this.options.namespace!, cluster);
      chart.node.addDependency(namespace);
    }

    return Promise.resolve(chart);
  }

  /**
   * Compatibility guardrails derived from the AWS EKS EFA/DRA guidance.
   * Environment checks respect {@link DranetAddOnProps.validationMode}.
   */
  private validate(clusterInfo: ClusterInfo): void {
    const mode = this.options.validationMode ?? DraValidationMode.ERROR;

    // 1. Minimum Kubernetes version (AWS: EFA DRA driver requires 1.34+).
    const version = clusterInfo.version?.version;
    if (version && version !== "auto") {
      const coerced = semver.coerce(version);
      if (coerced && semver.lt(coerced, MIN_K8S_VERSION)) {
        this.report(mode,
          `requires Amazon EKS Kubernetes ${MIN_K8S_VERSION} or later, but the cluster is ${version}. `
          + `Use the EFA device plugin on older versions.`);
      }
    }
  }

  /**
   * Karpenter coverage check. Runs after every addon is scheduled so it does not depend on
   * addon ordering. Karpenter >= 1.15 can dynamically provision DRA capacity for some drivers
   * (Alpha, opt-in via `KarpenterV1AddOn({ dra })`); otherwise DRA pods only bind to existing
   * (static) capacity. Always a warning, never an error; `DraValidationMode.SKIP` silences it.
   */
  postDeploy(clusterInfo: ClusterInfo, _teams: Team[]): void {
    if (this.options.validationMode === DraValidationMode.SKIP) {
      return;
    }
    const warning = karpenterDraCoverageWarning(clusterInfo, KarpenterDraDriver.EFA);
    if (warning) {
      this.report(DraValidationMode.WARN, warning);
    }
  }

  /**
   * Emits a guardrail violation as an error or a warning depending on the
   * configured {@link DraValidationMode}.
   */
  private report(mode: DraValidationMode, message: string): void {
    const full = `DranetAddOn: ${message} `
      + `See https://docs.aws.amazon.com/eks/latest/userguide/device-management-efa.html`;
    switch (mode) {
      case DraValidationMode.SKIP:
        return;
      case DraValidationMode.WARN:
        userLog.warn(full);
        return;
      case DraValidationMode.ERROR:
      default:
        throw new Error(full);
    }
  }
}
