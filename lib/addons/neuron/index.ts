import { Construct } from "constructs";
import * as semver from "semver";
import { KubernetesManifest } from "aws-cdk-lib/aws-eks";
import { ClusterAddOn, ClusterInfo, ClusterPostDeploy, DraValidationMode, Team, Values } from "../../spi";
import * as utils from "../../utils";
import { userLog } from "../../utils/log-utils";
import { HelmAddOn, HelmAddOnProps, HelmAddOnUserProps } from "../helm-addon";
import { KarpenterDraDriver, karpenterDraCoverageWarning } from "../karpenter/dra";
import { NeuronMonitorManifest } from "./neuron-monitor-customization";

/**
 * The Neuron Helm chart (device plugin, scheduler, node problem detector, and DRA
 * driver) is published as an OCI chart in the public ECR gallery. Device management
 * mode (device plugin vs DRA) is a single chart value, so both are served by one addon.
 */
const NEURON_CHART_REPOSITORY = "oci://public.ecr.aws/neuron/neuron-helm-chart";

/**
 * Minimum Amazon EKS Kubernetes version supported by the Neuron DRA driver.
 * Note: node AMIs must be 1.34.2+ (1.34.0/1.34.1 are unsupported due to an
 * upstream DRA regression).
 * @see https://awsdocs-neuron.readthedocs-hosted.com/en/latest/deploy/eks/dra.html
 */
const MIN_DRA_K8S_VERSION = "1.34.0";

/**
 * How the Neuron addon exposes Trainium/Inferentia devices to Kubernetes.
 */
export enum NeuronDeviceManagement {
  /** The Neuron device plugin (`aws.amazon.com/neuron` extended resources). Default. */
  DEVICE_PLUGIN = "device-plugin",
  /** The Neuron DRA driver (`resource.k8s.io` devices, DeviceClass `neuron.aws.com`). */
  DRA = "dra",
}

/**
 * User provided options for the Neuron addon.
 */
export interface NeuronAddOnProps extends HelmAddOnUserProps {
  /**
   * Create the namespace via CDK. Defaults to false because the chart installs
   * into `kube-system`, which always exists.
   * @default false
   */
  createNamespace?: boolean;

  /**
   * Whether to install the Neuron device plugin or the Neuron DRA driver. These
   * are mutually exclusive modes of the same chart and cannot manage the same
   * device on one node.
   * @default NeuronDeviceManagement.DEVICE_PLUGIN
   */
  deviceManagement?: NeuronDeviceManagement;

  /**
   * Enable the Neuron node problem detector (`npd.enabled`).
   * @default false
   */
  enableNodeProblemDetector?: boolean;

  /**
   * How to react to DRA compatibility guardrail violations (only applies when
   * `deviceManagement` is `dra`).
   * @default DraValidationMode.ERROR
   */
  validationMode?: DraValidationMode;
}

const defaultProps: HelmAddOnProps & NeuronAddOnProps = {
  name: "neuron-helm-chart",
  namespace: "kube-system",
  chart: "neuron-helm-chart",
  version: "1.11.2",
  release: "neuron-helm-chart",
  repository: NEURON_CHART_REPOSITORY,
  createNamespace: false,
  deviceManagement: NeuronDeviceManagement.DEVICE_PLUGIN,
  enableNodeProblemDetector: false,
  validationMode: DraValidationMode.ERROR,
  values: {},
};

/**
 * Maps the addon's typed props onto Helm chart values.
 */
function populateValues(options: NeuronAddOnProps): Values {
  const values: Values = options.values ?? {};
  utils.setPath(values, "npd.enabled", options.enableNodeProblemDetector ?? false);
  const dra = options.deviceManagement === NeuronDeviceManagement.DRA;
  utils.setPath(values, "draDriver.enabled", dra);
  if (dra) {
    // The chart already skips the device plugin when the DRA driver is on; set it
    // explicitly to match the EKS-documented install (the two cannot share a node).
    utils.setPath(values, "devicePlugin.enabled", false);
  }
  return values;
}

/**
 * Neuron addon.
 *
 * Installs the AWS Neuron stack via the official `neuron-helm-chart`. Choose the
 * device-management mode with {@link NeuronAddOnProps.deviceManagement}:
 *  - `device-plugin` (default): advertises `aws.amazon.com/neuron` /
 *    `aws.amazon.com/neuroncore` extended resources.
 *  - `dra`: enables the Neuron DRA driver (`draDriver.enabled=true`), advertising
 *    `resource.k8s.io` devices (DeviceClass/driver `neuron.aws.com`) with
 *    topology-aware allocation and dynamic LNC/UltraServer configuration.
 *
 * DRA guardrails (see {@link DraValidationMode}), enforced only in `dra` mode:
 *  - Kubernetes must be >= 1.34 (node AMIs must be 1.34.2+).
 *  - Not supported on EKS Auto Mode (hard failure). Auto Mode's built-in DRA covers NVIDIA
 *    GPUs and EFA only; use the Neuron device plugin there.
 *  - Karpenter: Neuron DRA supports static Karpenter capacity only. Karpenter 1.15 dynamic
 *    DRA provisioning covers NVIDIA GPU and EFA, not Neuron. A warning is logged when Karpenter
 *    is scheduled.
 *
 * @see https://awsdocs-neuron.readthedocs-hosted.com/en/latest/deploy/eks/setup.html
 * @see https://awsdocs-neuron.readthedocs-hosted.com/en/latest/deploy/eks/dra.html
 * @see https://docs.aws.amazon.com/eks/latest/userguide/device-management-neuron.html
 */
@utils.supportsALL
export class NeuronAddOn extends HelmAddOn implements ClusterPostDeploy {

  readonly options: NeuronAddOnProps;

  constructor(props?: NeuronAddOnProps) {
    super({ ...defaultProps, ...props });
    this.options = this.props as NeuronAddOnProps;
  }

  deploy(clusterInfo: ClusterInfo): Promise<Construct> {
    const cluster = clusterInfo.cluster;
    const values = populateValues(this.options);

    this.validate(clusterInfo);

    const chart = this.addHelmChart(clusterInfo, values);

    if (this.options.createNamespace === true) {
      const namespace = utils.createNamespace(this.options.namespace!, cluster);
      chart.node.addDependency(namespace);
    }

    return Promise.resolve(chart);
  }

  private isDra(): boolean {
    return this.options.deviceManagement === NeuronDeviceManagement.DRA;
  }

  /**
   * DRA compatibility guardrails derived from the Neuron EKS DRA guidance. Only
   * applies in `dra` mode; the device plugin path has no such constraints.
   */
  private validate(clusterInfo: ClusterInfo): void {
    if (!this.isDra()) {
      return;
    }

    // The Neuron DRA driver is not supported on Auto Mode (Auto Mode's built-in DRA covers
    // NVIDIA GPUs and EFA only) — a hard failure regardless of mode.
    if (clusterInfo.autoMode) {
      throw new Error(
        `NeuronAddOn: deviceManagement '${NeuronDeviceManagement.DRA}' is not supported on EKS Auto Mode. `
        + `Use the default device plugin, or a non-Auto-Mode cluster. `
        + `See https://docs.aws.amazon.com/eks/latest/userguide/device-management-neuron.html`);
    }

    const mode = this.options.validationMode ?? DraValidationMode.ERROR;

    // 1. Minimum Kubernetes version (Neuron DRA requires control plane 1.34+).
    const version = clusterInfo.version?.version;
    if (version && version !== "auto") {
      const coerced = semver.coerce(version);
      if (coerced && semver.lt(coerced, MIN_DRA_K8S_VERSION)) {
        this.report(mode,
          `deviceManagement '${NeuronDeviceManagement.DRA}' requires Amazon EKS Kubernetes `
          + `${MIN_DRA_K8S_VERSION} or later, but the cluster is ${version}. `
          + `Use the default device plugin on older versions.`);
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
    if (!this.isDra() || this.options.validationMode === DraValidationMode.SKIP) {
      return;
    }
    const warning = karpenterDraCoverageWarning(clusterInfo, KarpenterDraDriver.NEURON);
    if (warning) {
      this.report(DraValidationMode.WARN, warning);
    }
  }

  /**
   * Emits a guardrail violation as an error or a warning depending on the
   * configured {@link DraValidationMode}.
   */
  private report(mode: DraValidationMode, message: string): void {
    const full = `NeuronAddOn: ${message} `
      + `See https://awsdocs-neuron.readthedocs-hosted.com/en/latest/deploy/eks/dra.html`;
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

/**
 * @deprecated Use {@link NeuronAddOn} instead (defaults to the device plugin).
 * Retained as an alias for backwards compatibility.
 */
export const NeuronDevicePluginAddOn = NeuronAddOn;

/**
 * @deprecated Use {@link NeuronAddOnProps} instead.
 */
export type NeuronDevicePluginAddOnProps = NeuronAddOnProps;

export interface NeuronMonitorAddOnProps {
  /**
   * The tag of the Neuron Monitor application's Docker image.
   * @default 'latest'
   */
  imageTag?: string;
  /**
   * Neuron Application's namespace
   * @default 'kube-system'
   */
  namespace?: string;
  /**
  * Application's port
  * @default 9010
  */
  port?: number;
  /**
  * To Create Namespace using CDK. This should be done only for the first time.
  */
  createNamespace?: boolean;
}

const monitorDefaultProps: NeuronMonitorAddOnProps = {
  namespace: "kube-system",
  imageTag: "1.0.0",
  port: 9010
};


export class NeuronMonitorAddOn implements ClusterAddOn {

  readonly options: NeuronMonitorAddOnProps;

  constructor(props?: NeuronMonitorAddOnProps) {
    this.options = { ...monitorDefaultProps, ...props };
  }

  @utils.dependable(NeuronAddOn.name)
  deploy(clusterInfo: ClusterInfo): Promise<Construct> {

    const cluster = clusterInfo.cluster;

    const manifest = new NeuronMonitorManifest().generate(this.options.namespace!, this.options.imageTag!, this.options.port!);

    const neuronMonitorManifest = new KubernetesManifest(cluster.stack, "neuron-monitor-manifest", {
      cluster,
      manifest: manifest,
      overwrite: true
    });

    if (this.options.createNamespace === true) {
      // Let CDK Create the Namespace
      const namespace = utils.createNamespace(this.options.namespace!, cluster);
      neuronMonitorManifest.node.addDependency(namespace);
    }

    return Promise.resolve(neuronMonitorManifest);

  }
}
