import { Construct } from 'constructs';
import * as semver from "semver";
import { merge } from "ts-deepmerge";
import { ClusterInfo, ClusterPostDeploy, DraValidationMode, Team, Values } from "../../spi";
import { createNamespace, setPath, supportsALL } from "../../utils";
import { userLog } from "../../utils/log-utils";
import { HelmAddOn, HelmAddOnProps, HelmAddOnUserProps } from "../helm-addon";
import { ValuesSchema } from './values';
import { KarpenterDraDriver, karpenterDraCoverageWarning } from "../karpenter/dra";

/**
 * Minimum Amazon EKS Kubernetes version supported by the NVIDIA DRA driver.
 * Note: the GPU Operator's GPUCluster (DRA) workflow additionally requires Kubernetes
 * v1.34.2+ on the nodes, an NVIDIA driver 580+, and a CDI-capable runtime (the EKS
 * AL2023/Bottlerocket NVIDIA AMIs). Only the minor version is known at synth time.
 * @see https://docs.aws.amazon.com/eks/latest/userguide/device-management-nvidia-dra-device-plugin.html
 * @see https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/release-notes.html
 */
const MIN_DRA_K8S_VERSION = "1.34.0";

/**
 * Driver Manager version the DRA driver needs with GPU Operator v26.7.3
 * (known issue: the chart default keeps the previous version).
 * @see https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/release-notes.html
 */
const DRA_DRIVER_MANAGER_VERSION = "v0.13.0";

/**
 * User provided options for the Helm Chart
 */
export interface GpuOperatorAddonProps extends HelmAddOnUserProps {
  /**
   * To Create Namespace using CDK
   */
  createNamespace?: boolean;

  /**
   * Enable the Dynamic Resource Allocation (DRA) enablement stack (the GPUCluster
   * CR + NVIDIA DRA driver) instead of the device-plugin ClusterPolicy stack.
   * Sets `gpuCluster.deployCR=true` and `clusterPolicy.deployCR=false` (the two CRs
   * are mutually exclusive), so GPUs are advertised as `resource.k8s.io` devices.
   * @default false
   */
  enableDra?: boolean;

  /**
   * When `enableDra` is set, enable the ComputeDomains (Multi-Node NVLink) capability
   * of the DRA driver (`draDriver.computeDomains.enabled`).
   * @default true
   */
  enableComputeDomains?: boolean;

  /**
   * When `enableDra` is set, alpha DRA-driver feature gates to enable
   * (`draDriver.featureGates`), e.g. `{ MPSSupport: true }`.
   */
  draFeatureGates?: { [key: string]: boolean };

  /**
   * How to react to DRA compatibility guardrail violations (only applies when
   * `enableDra` is set).
   * @default DraValidationMode.ERROR
   */
  validationMode?: DraValidationMode;

  values?: ValuesSchema;
}

/**
 * Default props to be used when creating the Helm chart
 */
const defaultProps: HelmAddOnProps & GpuOperatorAddonProps = {
    name: "gpu-operator-addon",
    namespace: "gpu-operator",
    chart: "gpu-operator",
    // v26.7.3 ships DCGM Exporter 4.9.0, which renames default metrics to DCGM 4.7 field
    // names (e.g. DCGM_FI_DEV_GPU_UTIL -> DCGM_FI_DEV_GPU_UTIL_RATIO, 0-1) and the
    // driver-version label (DCGM_FI_DRIVER_VERSION -> DCGM_FI_SYSTEM_DRIVER_VERSION).
    version: "v26.7.3",
    release: "nvidia-gpu-operator",
    repository:  "https://nvidia.github.io/gpu-operator",
    createNamespace: true,
    enableDra: false,
    validationMode: DraValidationMode.ERROR,
    values: {}
};

/**
 * Maps the addon's DRA convenience props onto Helm chart values. Leaves the
 * device-plugin ClusterPolicy defaults untouched unless `enableDra` is set.
 */
function populateValues(options: GpuOperatorAddonProps): Values {
    const values: Values = options.values ?? {};
    if (options.enableDra) {
        // The GPUCluster (DRA) and ClusterPolicy (device plugin) CRs are mutually
        // exclusive — enabling DRA requires flipping both.
        setPath(values, "gpuCluster.deployCR", true);
        setPath(values, "clusterPolicy.deployCR", false);
        setPath(values, "draDriver.computeDomains.enabled", options.enableComputeDomains ?? true);
        if (options.draFeatureGates && Object.keys(options.draFeatureGates).length > 0) {
            setPath(values, "draDriver.featureGates", merge(values.draDriver?.featureGates ?? {}, options.draFeatureGates));
        }
        // v26.7.3 known issue: the DRA driver needs Driver Manager v0.13.0, but the chart
        // defaults keep the previous version. Only relevant when the operator manages the
        // driver; an explicit `driver.manager.version` wins.
        if (values.driver?.enabled !== false && values.driver?.manager?.version === undefined) {
            setPath(values, "driver.manager.version", DRA_DRIVER_MANAGER_VERSION);
        }
    }
    return values;
}

/**
 * Main class to instantiate the Helm chart for NVIDIA GPU operator
 * GPU operator manages the software and drivers needed for GPU accelerated workloads
 * It validates all requisite software is installed before scheduling GPU workcload
 * Using MIG (Multi Instance GPUs) allows you to virtually split your GPU into multiple units
 *
 * Set `enableDra` to manage GPUs via Dynamic Resource Allocation (the GPUCluster CR
 * and NVIDIA DRA driver) instead of the device-plugin ClusterPolicy stack.
 *
 * For Karpenter dynamic (scale-from-zero) DRA provisioning, pair with
 * `KarpenterV1AddOn({ version: ">=1.15", dra: { nvidiaGpu: true } })` (Alpha). That covers
 * whole GPUs (`gpu.nvidia.com`) only; MIG and ComputeDomain claims still need static
 * capacity. Without the gate, DRA pods only bind to existing (static) capacity and a warning
 * is logged.
 */
@supportsALL
export class GpuOperatorAddon extends HelmAddOn implements ClusterPostDeploy {

  readonly options: GpuOperatorAddonProps;

  constructor(props?: GpuOperatorAddonProps) {
    super({...defaultProps, ...props});
    this.options = this.props as GpuOperatorAddonProps;
  }

  deploy(clusterInfo: ClusterInfo): Promise<Construct> {
    const cluster = clusterInfo.cluster;
    const values = populateValues(this.options);

    this.validate(clusterInfo);

    const chart = this.addHelmChart(clusterInfo, values);

    if( this.options.createNamespace == true){
      // Let CDK Create the Namespace
      const namespace = createNamespace(this.options.namespace! , cluster);
      chart.node.addDependency(namespace);
    }
    return Promise.resolve(chart);
  }

  /**
   * DRA compatibility guardrails. Only applies when `enableDra` is set; the
   * device-plugin ClusterPolicy path has no such constraints.
   */
  private validate(clusterInfo: ClusterInfo): void {
    if (!this.options.enableDra) {
      return;
    }

    // Auto Mode (1.36+) ships its own built-in NVIDIA DRA driver, so installing the GPU
    // Operator's DRA stack on it is a hard failure regardless of mode.
    if (clusterInfo.autoMode) {
      throw new Error(
        `GpuOperatorAddon: 'enableDra' is not supported on EKS Auto Mode. Auto Mode on Kubernetes 1.36+ `
        + `has a built-in NVIDIA DRA driver (create the DeviceClass yourself); otherwise use the default `
        + `device-plugin stack, or a non-Auto-Mode cluster. `
        + `See https://docs.aws.amazon.com/eks/latest/userguide/device-management-nvidia-dra-device-plugin.html`);
    }

    const mode = this.options.validationMode ?? DraValidationMode.ERROR;

    // 1. Minimum Kubernetes version (NVIDIA DRA driver requires 1.34+).
    const version = clusterInfo.version?.version;
    if (version && version !== "auto") {
      const coerced = semver.coerce(version);
      if (coerced && semver.lt(coerced, MIN_DRA_K8S_VERSION)) {
        this.report(mode,
          `'enableDra' requires Amazon EKS Kubernetes ${MIN_DRA_K8S_VERSION} or later, but the cluster is `
          + `${version}. Use the default device-plugin stack on older versions.`);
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
    if (!this.options.enableDra || this.options.validationMode === DraValidationMode.SKIP) {
      return;
    }
    const warning = karpenterDraCoverageWarning(clusterInfo, KarpenterDraDriver.NVIDIA_GPU);
    if (warning) {
      this.report(DraValidationMode.WARN, warning);
    }
  }

  /**
   * Emits a guardrail violation as an error or a warning depending on the
   * configured {@link DraValidationMode}.
   */
  private report(mode: DraValidationMode, message: string): void {
    const full = `GpuOperatorAddon: ${message} `
      + `See https://docs.aws.amazon.com/eks/latest/userguide/device-management-nvidia-dra-device-plugin.html`;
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
