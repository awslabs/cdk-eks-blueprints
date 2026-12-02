import { Duration } from "aws-cdk-lib";
import { Construct } from "constructs";
import { merge } from "ts-deepmerge";
import { ClusterInfo, Values } from "../../spi";
import { createNamespace, dependable, setPath, supportsALL } from "../../utils";
import { userLog } from "../../utils/log-utils";
import { HelmAddOn, HelmAddOnProps, HelmAddOnUserProps } from "../helm-addon";
import { KubectlProvider } from "../helm-addon/kubectl-provider";

/**
 * KServe controller deployment mode.
 * @see https://kserve.github.io/website/latest/admin-guide/kubernetes-deployment/
 */
export enum KServeDeploymentMode {
  /**
   * Plain Kubernetes Deployments — no Knative/Istio required (formerly "RawDeployment").
   * Recommended on EKS. Note: scale-to-zero for HTTP is not supported in this mode.
   */
  STANDARD = "Standard",
  /** Knative Serving + Istio (scale-to-zero). Requires Knative and Istio installed first. */
  KNATIVE = "Knative",
  /**
   * ModelMesh multi-model serving.
   * @deprecated Not a supported controller-wide default as of KServe v0.21 (the chart documents
   * only `Standard` and `Knative`), and ModelMesh itself is a separate install
   * (`kserve/modelmesh-serving`). Prefer {@link KServeDeploymentMode.STANDARD}.
   */
  MODEL_MESH = "ModelMesh",
}

/**
 * OCI registry hosting all KServe charts.
 */
const KSERVE_OCI_REGISTRY = "oci://ghcr.io/kserve/charts";

/**
 * User provided options for the KServe addon.
 */
export interface KServeAddOnProps extends HelmAddOnUserProps {
  /**
   * Create the namespace via CDK.
   * @default true
   */
  createNamespace?: boolean;

  /**
   * Controller deployment mode. Defaults to {@link KServeDeploymentMode.STANDARD}
   * (no Knative/Istio) — the recommended mode on EKS.
   * @default KServeDeploymentMode.STANDARD
   */
  deploymentMode?: KServeDeploymentMode;

  /**
   * Enable the Gateway API networking path (`kserve.controller.gateway.ingressGateway.enableGatewayApi`).
   * Requires the Gateway API CRDs and a GatewayClass installed on the cluster
   * (see {@link GatewayApiCrdsAddOn}).
   * @default false
   */
  enableGatewayApi?: boolean;

  /**
   * Install the default `ClusterServingRuntime`s (sklearn, xgboost, huggingface/vLLM, triton,
   * …) via the separate `kserve-runtime-configs` chart (`kserve.servingruntime.enabled=true`).
   * Since v0.20 the `kserve-resources` chart no longer ships them; without runtimes an
   * `InferenceService` that only sets `modelFormat` has nothing to resolve to. The runtimes
   * chart is installed after the controller is ready (its validating webhooks must be up).
   * @default true
   */
  installServingRuntimes?: boolean;
}

/**
 * Default props used when creating the Helm charts.
 * @see https://github.com/kserve/kserve
 */
const defaultProps: HelmAddOnProps & KServeAddOnProps = {
  name: "kserve",
  namespace: "kserve",
  // The controller (resources) chart; the CRD chart is installed separately in deploy().
  chart: "kserve-resources",
  version: "v0.21.0",
  release: "kserve",
  repository: `${KSERVE_OCI_REGISTRY}/kserve-resources`,
  createNamespace: true,
  deploymentMode: KServeDeploymentMode.STANDARD,
  enableGatewayApi: false,
  installServingRuntimes: true,
  values: {},
};

/**
 * Maps the addon's typed props onto the controller chart values (all under `kserve`).
 */
function populateValues(options: KServeAddOnProps): Values {
  const values: Values = options.values ?? {};
  setPath(values, "kserve.controller.deploymentMode",
    options.deploymentMode ?? KServeDeploymentMode.STANDARD);
  if (options.enableGatewayApi) {
    setPath(values, "kserve.controller.gateway.ingressGateway.enableGatewayApi", true);
  }
  return values;
}

/**
 * KServe addon.
 *
 * Installs KServe — the CNCF model-serving control plane (`InferenceService`,
 * `ServingRuntime`/`ClusterServingRuntime`, `InferenceGraph`, `TrainedModel` CRDs). Installs the
 * `kserve-crd` chart first, then the `kserve-resources` controller chart, then (by default) the
 * `kserve-runtime-configs` chart with the default `ClusterServingRuntime`s — all OCI charts
 * from `ghcr.io/kserve/charts`. The `LLMInferenceService` CRD/controller ship in the separate
 * `kserve-llmisvc-crd` / `kserve-llmisvc-resources` charts and are **not** installed here.
 *
 * Prerequisites (install first): {@link CertManagerAddOn} (webhook certs; KServe requires
 * cert-manager >= 1.15). With `enableGatewayApi`, Gateway API CRDs (KServe v0.21 targets
 * Gateway API v1.5.x) and a `Gateway` named `kserve/kserve-ingress-gateway` are needed. In
 * {@link KServeDeploymentMode.KNATIVE} mode, Knative Serving + Istio must also be present;
 * {@link KServeDeploymentMode.STANDARD} (the default) needs neither. GPU model serving
 * additionally needs GPU nodes via {@link GpuOperatorAddon} (or the device plugin).
 *
 * @see https://kserve.github.io/website/docs/admin-guide/kubernetes-deployment
 */
@supportsALL
export class KServeAddOn extends HelmAddOn {

  readonly options: KServeAddOnProps;

  constructor(props?: KServeAddOnProps) {
    super({ ...defaultProps, ...props });
    this.options = this.props as KServeAddOnProps;
  }

  @dependable("CertManagerAddOn")
  deploy(clusterInfo: ClusterInfo): Promise<Construct> {
    const cluster = clusterInfo.cluster;

    if (this.options.deploymentMode === KServeDeploymentMode.KNATIVE) {
      userLog.warn(
        "KServeAddOn: 'Knative' deployment mode requires Knative Serving and Istio to be "
        + "installed on the cluster (e.g. the KnativeOperatorAddon + istio addons). Use "
        + "'Standard' mode to avoid that dependency on EKS.");
    }
    if (this.options.deploymentMode === KServeDeploymentMode.MODEL_MESH) {
      userLog.warn(
        "KServeAddOn: 'ModelMesh' is not a supported default deployment mode for the KServe "
        + "controller (supported: Standard, Knative) and requires kserve/modelmesh-serving to be "
        + "installed separately. Use 'Standard' on EKS.");
    }

    let values = populateValues(this.options);
    values = merge(values, this.props.values ?? {});

    // CRDs first: the kserve-crd chart must land before the controller chart.
    const crdChart = new KubectlProvider(clusterInfo).addHelmChart({
      name: "kserve-crd",
      release: "kserve-crd",
      chart: "kserve-crd",
      version: this.props.version,
      repository: `${KSERVE_OCI_REGISTRY}/kserve-crd`,
      namespace: this.options.namespace!,
      values: {},
      dependencyMode: false,
    });

    const installRuntimes = this.options.installServingRuntimes ?? true;
    // Wait for the controller (and its webhooks) when the runtimes chart follows it.
    const chart = this.addHelmChart(clusterInfo, values, undefined,
      installRuntimes ? true : undefined, installRuntimes ? Duration.minutes(10) : undefined);
    chart.node.addDependency(crdChart);

    if (installRuntimes) {
      const runtimesChart = new KubectlProvider(clusterInfo).addHelmChart({
        name: "kserve-runtime-configs",
        release: "kserve-runtime-configs",
        chart: "kserve-runtime-configs",
        version: this.props.version,
        repository: `${KSERVE_OCI_REGISTRY}/kserve-runtime-configs`,
        namespace: this.options.namespace!,
        values: { kserve: { version: this.props.version, servingruntime: { enabled: true } } },
        dependencyMode: false,
      });
      runtimesChart.node.addDependency(chart);
    }

    if (this.options.createNamespace === true) {
      const namespace = createNamespace(this.options.namespace!, cluster);
      crdChart.node.addDependency(namespace);
      chart.node.addDependency(namespace);
    }
    return Promise.resolve(chart);
  }
}
