import { CfnPodIdentityAssociation, ICluster } from "aws-cdk-lib/aws-eks";
import * as iam from "aws-cdk-lib/aws-iam";
import { Construct } from "constructs";
import { merge } from "ts-deepmerge";
import { ClusterInfo, Values } from "../../spi";
import { createNamespace, setPath, supportsALL } from "../../utils";
import { userLog } from "../../utils/log-utils";
import { HelmAddOn, HelmAddOnProps, HelmAddOnUserProps } from "../helm-addon";
import { SecretProviderClass } from "../secrets-store/csi-driver-provider-aws-secrets";
import { syncSecretsManagerSecrets } from "../secrets-store/synced-secrets";

/**
 * Convenience description of a single model served by the vLLM serving engine.
 * Maps onto one entry of the chart's `servingEngineSpec.modelSpec[]` list. For full
 * control (multiple models, LMCache, disaggregated prefill, HAMi, etc.) pass the raw
 * `values` instead.
 */
export interface VllmModelSpec {
  /** Deployment name for the model (`servingEngineSpec.modelSpec[].name`). */
  name: string;
  /** Hugging Face model id to serve, e.g. `mistralai/Mistral-7B-Instruct-v0.2` (`modelURL`). */
  modelURL: string;
  /** Serving-engine image repository. @default "vllm/vllm-openai" */
  repository?: string;
  /**
   * Serving-engine image tag. Pinned rather than the mutable `latest`.
   * @default "v0.34.0"
   */
  tag?: string;
  /** Number of serving replicas (`replicaCount`). @default 1 */
  replicaCount?: number;
  /**
   * CPU request per replica (`requestCPU`). Required by the chart template.
   * @default 6
   */
  requestCPU?: number;
  /**
   * Memory request per replica (`requestMemory`). Required by the chart template.
   * @default "16Gi"
   */
  requestMemory?: string;
  /** Number of GPUs to request per replica (`requestGPU`). @default 1 */
  requestGPU?: number;
  /**
   * Name of a pre-existing Kubernetes Secret holding the Hugging Face token, mapped to
   * `servingEngineSpec.modelSpec[].hf_token.secretName`. The key defaults to `HF_TOKEN`.
   */
  hfTokenSecretName?: string;
  /** Secret key for the Hugging Face token. @default "HF_TOKEN" */
  hfTokenSecretKey?: string;
}

/**
 * User provided options for the vLLM production-stack Helm chart.
 */
export interface VllmAddOnProps extends HelmAddOnUserProps {
  /**
   * Create the namespace via CDK.
   * @default true
   */
  createNamespace?: boolean;

  /**
   * Models to serve. Each becomes an entry in `servingEngineSpec.modelSpec`. Omit and
   * supply `values` directly for advanced configurations.
   */
  models?: VllmModelSpec[];

  /**
   * Enable the KV-cache-aware router in front of the serving engines
   * (`routerSpec.enableRouter`).
   * @default true
   */
  enableRouter?: boolean;

  /**
   * Disable the `kube-prometheus-stack` and `prometheus-adapter` subcharts that the
   * chart pulls in (v0.1.11+). Recommended on EKS Blueprints, where observability is
   * usually provided by the `adot`/`amp`/`prometheus-node-exporter` addons.
   * @default true
   */
  disableBundledMonitoring?: boolean;

  /**
   * Existing AWS Secrets Manager secret (plain string) holding the vLLM API key. It is synced
   * into the Kubernetes Secret `<release>-api-key` by the Secrets Store CSI driver and mapped to
   * `servingEngineSpec.vllmApiKey` (the router inherits it). The router and engine pods read
   * it through EKS Pod Identity. Requires `SecretsStoreAddOn` and `EksPodIdentityAgentAddOn`
   * (built in on Auto Mode).
   *
   * Without it, the OpenAI-compatible endpoints accept unauthenticated requests from anything
   * that can reach the (ClusterIP) Services. Never put the key itself in `values`: the chart
   * would store it in the CloudFormation template.
   */
  apiKeySecretName?: string;
}

/**
 * Default props used when creating the Helm chart.
 * @see https://github.com/vllm-project/production-stack
 */
const defaultProps: HelmAddOnProps & VllmAddOnProps = {
  name: "vllm-stack",
  namespace: "vllm",
  chart: "vllm-stack",
  version: "0.1.14",
  release: "vllm",
  repository: "https://vllm-project.github.io/production-stack",
  createNamespace: true,
  enableRouter: true,
  disableBundledMonitoring: true,
  values: {},
};

/** Default vLLM serving-engine image tag for {@link VllmModelSpec.tag}. */
const DEFAULT_VLLM_IMAGE_TAG = "v0.34.0";

/**
 * Maps the addon's typed convenience props onto Helm chart values.
 */
function populateValues(options: VllmAddOnProps): Values {
  const values: Values = options.values ?? {};

  setPath(values, "servingEngineSpec.enableEngine", true);
  setPath(values, "routerSpec.enableRouter", options.enableRouter ?? true);

  if (options.disableBundledMonitoring ?? true) {
    // Subcharts declared in v0.1.11+ (default off since then; set explicitly so a
    // future default flip can't clash with the adot/amp observability addons).
    setPath(values, "kube-prometheus-stack.enabled", false);
    setPath(values, "prometheus-adapter.enabled", false);
  }


  if (options.models && options.models.length > 0) {
    const modelSpec = options.models.map((m) => {
      const spec: Values = {
        name: m.name,
        modelURL: m.modelURL,
        repository: m.repository ?? "vllm/vllm-openai",
        tag: m.tag ?? DEFAULT_VLLM_IMAGE_TAG,
        replicaCount: m.replicaCount ?? 1,
        // The chart `required`s requestCPU/requestMemory; omitting them fails the render.
        requestCPU: m.requestCPU ?? 6,
        requestMemory: m.requestMemory ?? "16Gi",
        requestGPU: m.requestGPU ?? 1,
      };
      if (m.hfTokenSecretName) {
        spec.hf_token = {
          secretName: m.hfTokenSecretName,
          secretKey: m.hfTokenSecretKey ?? "HF_TOKEN",
        };
      }
      return spec;
    });
    setPath(values, "servingEngineSpec.modelSpec", modelSpec);
  }

  return values;
}

/**
 * vLLM production-stack addon.
 *
 * Installs the vLLM production-stack (`vllm-stack` chart): a KV-cache-aware router in
 * front of one or more vLLM serving engines exposing an OpenAI-compatible API. Intended
 * as the on-cluster model server that an agent's OpenAI-style calls hit.
 *
 * Requires GPU nodes with `nvidia.com/gpu` advertised — install {@link GpuOperatorAddon}
 * (or the NVIDIA device plugin) first; serving pods run under the `nvidia` RuntimeClass.
 * Pair with `neuron` for the vLLM Neuron backend on Inferentia/Trainium.
 *
 * GPUs are requested via the extended resource `nvidia.com/gpu` (`requestGPU`); the chart
 * (as of 0.1.14) has no pod-level `resourceClaims`, so it cannot consume DRA-advertised GPUs.
 * Services are `ClusterIP` and the chart Ingress is off by default. Set
 * {@link VllmAddOnProps.apiKeySecretName} (AWS Secrets Manager) to require an API key.
 *
 * @see https://github.com/vllm-project/production-stack
 */
@supportsALL
export class VllmAddOn extends HelmAddOn {

  readonly options: VllmAddOnProps;

  constructor(props?: VllmAddOnProps) {
    super({ ...defaultProps, ...props });
    this.options = this.props as VllmAddOnProps;
  }

  deploy(clusterInfo: ClusterInfo): Promise<Construct> {
    const cluster = clusterInfo.cluster;
    if (!this.options.apiKeySecretName && !this.props.values?.servingEngineSpec?.vllmApiKey) {
      userLog.warn("VllmAddOn: no apiKeySecretName set — the vLLM router/engines accept "
        + "unauthenticated requests from anything that can reach them in-cluster.");
    }
    let values = populateValues(this.options);
    values = merge(values, this.props.values ?? {});

    const namespace = this.options.namespace!;
    const ns = this.options.createNamespace === true ? createNamespace(namespace, cluster) : undefined;
    const prerequisites: Construct[] = ns ? [ns] : [];
    let secretProviderClass: SecretProviderClass | undefined;

    if (this.options.apiKeySecretName) {
      if (!clusterInfo.autoMode && !clusterInfo.getScheduledAddOn("EksPodIdentityAgentAddOn")) {
        throw new Error("VllmAddOn: `apiKeySecretName` is read through EKS Pod Identity; "
          + "add EksPodIdentityAgentAddOn to the blueprint.");
      }
      const release = this.options.release!;
      const roles: iam.Role[] = [];
      // The router keeps the service account its chart creates (with its RBAC); the engines
      // get one from CDK, since the chart doesn't create it.
      const routerSa = `${release}-router-service-account`;
      const engineSa = `${release}-engine`;
      roles.push(this.podIdentity(cluster, "router", namespace, routerSa, ns, prerequisites));
      const engineSaManifest = cluster.addManifest("vllm-engine-sa", {
        apiVersion: "v1", kind: "ServiceAccount", metadata: { name: engineSa, namespace },
      });
      if (ns) { engineSaManifest.node.addDependency(ns); }
      prerequisites.push(engineSaManifest);
      roles.push(this.podIdentity(cluster, "engine", namespace, engineSa, ns, prerequisites));

      const apiKeySecret = `${release}-api-key`;
      const synced = syncSecretsManagerSecrets(clusterInfo, { roles, namespace, dependsOn: prerequisites },
        `${release}-secrets`, [{ secretsManagerName: this.options.apiKeySecretName, kubernetesSecretName: apiKeySecret, keys: "VLLM_API_KEY" }]);
      secretProviderClass = synced.secretProviderClass;

      setPath(values, "servingEngineSpec.vllmApiKey", { secretName: apiKeySecret, secretKey: "VLLM_API_KEY" });
      setPath(values, "routerSpec.extraVolumes", [...(values.routerSpec?.extraVolumes ?? []), synced.volume]);
      setPath(values, "routerSpec.extraVolumeMounts", [...(values.routerSpec?.extraVolumeMounts ?? []), synced.volumeMount]);
      const models: Values[] = values.servingEngineSpec?.modelSpec ?? [];
      setPath(values, "servingEngineSpec.modelSpec", models.map(m => ({
        ...m,
        serviceAccountName: m.serviceAccountName ?? engineSa,
        extraVolumes: [...(m.extraVolumes ?? []), synced.volume],
        extraVolumeMounts: [...(m.extraVolumeMounts ?? []), synced.volumeMount],
      })));
    }

    const chart = this.addHelmChart(clusterInfo, values);
    prerequisites.forEach(p => chart.node.addDependency(p));
    secretProviderClass?.addDependent(chart);
    return Promise.resolve(chart);
  }

  private podIdentity(cluster: ICluster, component: string, namespace: string, serviceAccount: string,
    ns: Construct | undefined, prerequisites: Construct[]): iam.Role {
    const role = new iam.Role(cluster, `vllm-${component}-role`, {
      assumedBy: new iam.SessionTagsPrincipal(new iam.ServicePrincipal("pods.eks.amazonaws.com")),
    });
    const association = new CfnPodIdentityAssociation(cluster, `vllm-${component}-pod-identity`, {
      clusterName: cluster.clusterName, namespace, serviceAccount, roleArn: role.roleArn,
    });
    if (ns) { association.node.addDependency(ns); }
    prerequisites.push(association);
    return role;
  }
}
