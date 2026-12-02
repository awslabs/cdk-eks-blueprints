import * as cdk from "aws-cdk-lib";
import { Construct } from "constructs";
import * as semver from "semver";
import { BlueprintBuilder, EksBlueprint } from "../stacks";
import * as addons from "../addons";
import { KServeDeploymentMode } from "../addons";
import { ClusterAddOn } from "../spi";
import { cloneDeep } from "../utils";
import { userLog } from "../utils/log-utils";

/**
 * How the GPU serving pattern advertises NVIDIA GPUs to Kubernetes.
 */
export enum GpuDeviceManagement {
  /**
   * NVIDIA Kubernetes device plugin — GPUs as integer `nvidia.com/gpu` extended resources.
   * The broadly-supported default; works on all EKS versions and with dynamic Karpenter.
   */
  DEVICE_PLUGIN = "device-plugin",
  /**
   * NVIDIA DRA driver (via the GPU Operator's GPUCluster CR) — GPUs as attribute-rich
   * `resource.k8s.io` devices with topology-aware/ComputeDomain allocation. Requires EKS
   * Kubernetes 1.34+ and is not installed on Auto Mode (Auto Mode 1.36+ has a built-in NVIDIA
   * DRA driver). Karpenter supports static capacity, or dynamic scale-from-zero with
   * `KarpenterV1AddOn` >= 1.15 and `dra: { nvidiaGpu: true }` (Alpha). Workloads must request
   * GPUs via ResourceClaims rather than `nvidia.com/gpu`.
   */
  DRA = "dra",
}

/**
 * RuntimeClass for isolated AWS Nitro Sandbox pods. Set it as `runtimeClassName` in a Sandbox
 * `podTemplate`. It ships with EKS Auto Mode on Kubernetes 1.36+.
 */
export const NITRO_ISOLATED_SANDBOX_RUNTIME_CLASS = "isolated-sandbox";

/**
 * RuntimeClass for confidential AWS Nitro Sandbox pods (Cedar policy + KMS attestation).
 * It ships with EKS Auto Mode on Kubernetes 1.36+.
 */
export const NITRO_CONFIDENTIAL_SANDBOX_RUNTIME_CLASS = "confidential-sandbox";

/**
 * Minimum Kubernetes version for AWS Nitro Sandboxes on EKS.
 */
export const MIN_NITRO_SANDBOX_K8S_VERSION = "1.36.0";

/**
 * Kernel-isolation runtime beneath agent-sandbox for the sandbox patterns.
 */
export enum SandboxRuntime {
  /**
   * gVisor userspace kernel (`runtimeClassName: gvisor`). Runs on any stock AL2023 EC2 node.
   * Not supported on EKS Auto Mode. The default on non-Auto-Mode clusters.
   */
  GVISOR = "gvisor",
  /**
   * AWS Nitro Sandboxes: a hardware-isolated VM per pod (`runtimeClassName: isolated-sandbox`
   * or `confidential-sandbox`). Built into EKS Auto Mode on Kubernetes 1.36+, with nothing to
   * install. The default on Auto Mode clusters.
   */
  NITRO = "nitro",
  /**
   * Kata Containers: a lightweight hardware VM per pod (`runtimeClassName: kata-qemu-runtime-rs`).
   * Needs KVM-capable nodes (`*.metal`, or nested-virtualization families such as c8i/m8i/r8i
   * launched with nested virtualization enabled). Not supported on EKS Auto Mode.
   */
  KATA = "kata",
}

/**
 * LLM provider gateway for the gateway patterns.
 */
export enum LlmGateway {
  /** LiteLLM: Python proxy with virtual keys, budgets and spend tracking. Needs PostgreSQL. The default. */
  LITELLM = "litellm",
  /** Bifrost: Go gateway with governance and virtual keys built in, for lower per-request overhead. */
  BIFROST = "bifrost",
}

/**
 * Configuration options for the AgenticBuilder.
 */
export class AgenticBuilderProps {
  /**
   * Set when targeting an EKS Auto Mode cluster. Auto Mode manages the LB controller,
   * CoreDNS, kube-proxy, and the VPC CNI, so the networking baseline is reduced to the
   * default ingress class. The sandbox patterns default to AWS Nitro Sandboxes on Auto Mode
   * (Kubernetes 1.36+), because gVisor/Kata cannot run on Auto Mode's managed nodes.
   */
  readonly isAutoModeCluster?: boolean;
}

/**
 * AgenticBuilder configures an EKS cluster as a platform for running and serving AI agents.
 *
 * Modeled on {@link ObservabilityBuilder}: pass per-addon values with the `with*Props`
 * setters, then compose a common stack with one of the `enable*PatternAddOns` methods.
 *
 * Patterns (call one — they each lay down the networking baseline they need):
 *  - {@link enableGatewayPatternAddOns} — LLM provider gateway (LiteLLM or Bifrost).
 *  - {@link enableServingPatternAddOns} — model-serving control plane (KServe, Standard mode).
 *  - {@link enableGpuServingPatternAddOns} — GPU model serving (GPU Operator + KServe + vLLM).
 *    Requires GPU nodes: use `.clusterProvider(GpuBuilder.gpuClusterProvider(options))`, or bring
 *    your own GPU node group or Karpenter NodePool.
 *  - {@link enableSandboxPatternAddOns} — untrusted agent-code isolation (agent-sandbox + gVisor
 *    or Kata, or AWS Nitro Sandboxes on Auto Mode).
 *  - {@link enableFullPatternAddOns} — gateway + serving + sandbox in one stack.
 */
export class AgenticBuilder extends BlueprintBuilder {

  private awsLoadbalancerProps: addons.AwsLoadBalancerControllerProps;
  private certManagerProps: addons.CertManagerAddOnProps;
  private liteLLMProps: addons.LiteLLMAddOnProps;
  private bifrostProps: addons.BifrostAddOnProps;
  private kserveProps: addons.KServeAddOnProps;
  private vllmProps: addons.VllmAddOnProps;
  private gpuOperatorProps: addons.GpuOperatorAddonProps;
  private agentSandboxProps: addons.AgentSandboxAddOnProps;
  private gvisorProps: addons.GvisorAddOnProps;
  private kataProps: addons.KataAddOnProps;
  private builderProps: AgenticBuilderProps;
  private usesNitroSandbox = false;

  /**
   * Ingress baseline the gateway/serving patterns depend on: the AWS Load Balancer Controller
   * (also a hard prerequisite of cert-manager). On Auto Mode the controller is managed, so this
   * collapses to the default ingress class. CoreDNS / kube-proxy / VPC CNI are cluster-core and
   * left to the cluster provider (or {@link ObservabilityBuilder}), not forced here.
   */
  private baselineAddOns(): ClusterAddOn[] {
    if (this.builderProps?.isAutoModeCluster) {
      return [new addons.ALBDefaultIngressClassAddOn()];
    }
    return [
      new addons.AwsLoadBalancerControllerAddOn(this.awsLoadbalancerProps),
    ];
  }

  /**
   * LLM provider-gateway pattern: networking baseline + an OpenAI-compatible gateway that
   * routes agent calls out to providers such as Bedrock.
   *
   *  - **LiteLLM** (default) needs a PostgreSQL database (e.g. Amazon RDS): supply it with
   *    {@link withLiteLLMProps} (`database`). Add `bedrock: true` (plus `EksPodIdentityAgentAddOn`)
   *    to let the gateway invoke Bedrock models through EKS Pod Identity.
   *  - **Bifrost**: configure with {@link withBifrostProps}; set `adminCredentialsSecretName`
   *    and `encryptionKeySecretName` so admin auth and config encryption are on.
   *
   * @param gateway which gateway to install; defaults to LiteLLM.
   */
  public enableGatewayPatternAddOns(gateway: LlmGateway = LlmGateway.LITELLM): AgenticBuilder {
    return this.addOns(
      ...this.baselineAddOns(),
      ...this.gatewayAddOns(gateway),
    );
  }

  /** The gateway addon, preceded by the secret prerequisites it needs. */
  private gatewayAddOns(gateway: LlmGateway): ClusterAddOn[] {
    if (gateway === LlmGateway.BIFROST) {
      const usesSecrets = !!(this.bifrostProps?.adminCredentialsSecretName || this.bifrostProps?.encryptionKeySecretName);
      return [...(usesSecrets ? this.secretPrerequisites() : []), new addons.BifrostAddOn(this.bifrostProps)];
    }
    // LiteLLM always reads its database credentials from Secrets Manager.
    return [...this.secretPrerequisites(), new addons.LiteLLMAddOn(this.liteLLMProps)];
  }

  /**
   * Addons that sync Secrets Manager secrets into the cluster: the Secrets Store CSI driver and
   * the EKS Pod Identity Agent (built in on Auto Mode). Skipped when already in the blueprint;
   * they must come before the addons that use them.
   */
  private secretPrerequisites(): ClusterAddOn[] {
    const present = (name: string) => (this.props.addOns ?? []).some(a => a.constructor.name === name);
    const result: ClusterAddOn[] = [];
    if (!present(addons.SecretsStoreAddOn.name)) {
      result.push(new addons.SecretsStoreAddOn());
    }
    if (!this.builderProps?.isAutoModeCluster && !present(addons.EksPodIdentityAgentAddOn.name)) {
      result.push(new addons.EksPodIdentityAgentAddOn());
    }
    return result;
  }

  /**
   * Model-serving pattern: networking baseline + cert-manager + KServe in `Standard` mode
   * (no Knative/Istio required on EKS). Override the mode via {@link withKServeProps}.
   */
  public enableServingPatternAddOns(): AgenticBuilder {
    return this.addOns(
      ...this.baselineAddOns(),
      new addons.CertManagerAddOn(this.certManagerProps),
      new addons.KServeAddOn({ deploymentMode: KServeDeploymentMode.STANDARD, ...this.kserveProps }),
    );
  }

  /**
   * GPU model-serving pattern: the serving pattern plus the NVIDIA GPU Operator, so an agent's
   * OpenAI-compatible calls hit models running on GPUs. Requires GPU nodes — provision them
   * with {@link GpuBuilder} or a GPU-capable node group.
   *
   * The serving engine differs by GPU mode:
   *  - **device plugin** (default): includes the vLLM production-stack, whose pods request
   *    `nvidia.com/gpu`.
   *  - **DRA**: vLLM is omitted — the vLLM production-stack chart (as of 0.1.14) can only request
   *    `nvidia.com/gpu` and cannot consume DRA-advertised GPUs via Helm values. KServe is wired
   *    instead (its `InferenceService` PodSpec can carry `resourceClaims`); supply a
   *    `ResourceClaimTemplate` and predictor claim via {@link withKServeProps}. To keep vLLM,
   *    use the device-plugin mode.
   *
   * @param deviceManagement how the GPU Operator advertises GPUs — the classic device plugin
   *   (default, `nvidia.com/gpu`) or the DRA driver (`resource.k8s.io` devices, K8s 1.34+).
   *   Explicit {@link withGpuOperatorProps} values take precedence over this toggle.
   */
  public enableGpuServingPatternAddOns(
    deviceManagement: GpuDeviceManagement = GpuDeviceManagement.DEVICE_PLUGIN,
  ): AgenticBuilder {
    const isDra = deviceManagement === GpuDeviceManagement.DRA;

    if (isDra && this.builderProps?.isAutoModeCluster) {
      throw new Error(
        "AgenticBuilder: GpuDeviceManagement.DRA is not supported on EKS Auto Mode (Auto Mode "
        + "manages GPUs itself; on Kubernetes 1.36+ it has a built-in NVIDIA DRA driver, so the GPU "
        + "Operator DRA stack must not be installed). Use GpuDeviceManagement.DEVICE_PLUGIN, or a "
        + "non-Auto-Mode cluster for this pattern.");
    }

    const patternAddOns: ClusterAddOn[] = [
      ...this.baselineAddOns(),
      new addons.CertManagerAddOn(this.certManagerProps),
      new addons.GpuOperatorAddon({ enableDra: isDra, ...this.gpuOperatorProps }),
      new addons.KServeAddOn({ deploymentMode: KServeDeploymentMode.STANDARD, ...this.kserveProps }),
    ];

    if (isDra) {
      userLog.warn(
        "AgenticBuilder: DRA GPU mode advertises GPUs as resource.k8s.io devices. The vLLM "
        + "production-stack chart requests nvidia.com/gpu and cannot consume DRA GPUs via Helm "
        + "values, so it is omitted from this pattern. Serve via KServe with a ResourceClaimTemplate "
        + "(withKServeProps), or use GpuDeviceManagement.DEVICE_PLUGIN to include vLLM.");
    } else {
      if (this.vllmProps?.apiKeySecretName) {
        patternAddOns.push(...this.secretPrerequisites());
      }
      patternAddOns.push(new addons.VllmAddOn(this.vllmProps));
    }

    return this.addOns(...patternAddOns);
  }

  /**
   * The agent-sandbox controller plus its kernel-isolation runtime. An explicit choice wins;
   * otherwise Nitro Sandboxes are used on Auto Mode and gVisor elsewhere. Nitro installs
   * nothing (Auto Mode ships the RuntimeClasses); {@link build} validates the cluster for it.
   */
  private sandboxAddOns(runtime?: SandboxRuntime): ClusterAddOn[] {
    const resolved = runtime
      ?? (this.builderProps?.isAutoModeCluster ? SandboxRuntime.NITRO : SandboxRuntime.GVISOR);
    if ((resolved === SandboxRuntime.GVISOR || resolved === SandboxRuntime.KATA) && this.builderProps?.isAutoModeCluster) {
      throw new Error(
        `AgenticBuilder: SandboxRuntime.${resolved.toUpperCase()} is not supported on EKS Auto Mode (its `
        + "installer edits host containerd on managed nodes). Use SandboxRuntime.NITRO (AWS Nitro Sandboxes, "
        + "built into Auto Mode on Kubernetes 1.36+).");
    }
    if (resolved === SandboxRuntime.NITRO) {
      this.usesNitroSandbox = true;
      return [new addons.AgentSandboxAddOn(this.agentSandboxProps)];
    }
    return [
      new addons.AgentSandboxAddOn(this.agentSandboxProps),
      resolved === SandboxRuntime.KATA
        ? new addons.KataAddOn(this.kataProps)
        : new addons.GvisorAddOn(this.gvisorProps),
    ];
  }

  /**
   * Agent-sandbox pattern: the agent-sandbox controller plus a kernel-isolation runtime.
   *  - **gVisor** (default off Auto Mode): `runtimeClassName: gvisor`; runs on any EC2 node.
   *  - **AWS Nitro Sandboxes** (default on Auto Mode, Kubernetes 1.36+): set
   *    `runtimeClassName: isolated-sandbox` (or `confidential-sandbox`) on Sandbox/Pod specs.
   *    Nothing extra is installed: Auto Mode ships the RuntimeClasses and provisions Nitro
   *    Enclaves-enabled nodes on demand. {@link build} checks the cluster supports it.
   *  - **Kata Containers** (opt in, not on Auto Mode): `runtimeClassName: kata-qemu-runtime-rs`;
   *    needs KVM-capable nodes. Configure with {@link withKataProps}.
   *
   * @param runtime sandbox runtime; defaults to Nitro on Auto Mode, gVisor otherwise.
   */
  public enableSandboxPatternAddOns(runtime?: SandboxRuntime): AgenticBuilder {
    return this.addOns(...this.sandboxAddOns(runtime));
  }

  /**
   * The full agentic platform: gateway + serving + sandbox on one cluster.
   *
   * @param runtime sandbox runtime; defaults to Nitro on Auto Mode, gVisor otherwise.
   * @param gateway LLM provider gateway; defaults to LiteLLM.
   */
  public enableFullPatternAddOns(runtime?: SandboxRuntime, gateway: LlmGateway = LlmGateway.LITELLM): AgenticBuilder {
    return this.addOns(
      ...this.baselineAddOns(),
      new addons.CertManagerAddOn(this.certManagerProps),
      new addons.KServeAddOn({ deploymentMode: KServeDeploymentMode.STANDARD, ...this.kserveProps }),
      ...this.gatewayAddOns(gateway),
      ...this.sandboxAddOns(runtime),
    );
  }

  /**
   * Builds the blueprint. When a sandbox pattern selected AWS Nitro Sandboxes, it first checks
   * that the cluster can run them. Kubernetes below 1.36 fails. A cluster not declared as Auto
   * Mode logs a warning, because off Auto Mode the nodes need a custom Nitro Sandbox AMI with
   * Nitro Enclaves enabled and the RuntimeClass objects applied.
   */
  public build(scope: Construct, id: string, stackProps?: cdk.StackProps): EksBlueprint {
    if (this.usesNitroSandbox) {
      this.validateNitroSandbox();
    }
    return super.build(scope, id, stackProps);
  }

  private validateNitroSandbox(): void {
    const docs = "See https://docs.aws.amazon.com/eks/latest/userguide/sandboxing-isolated-setup.html";
    const version = this.props.version;
    if (version && version !== "auto") {
      const coerced = semver.coerce(version.version);
      if (coerced && semver.lt(coerced, MIN_NITRO_SANDBOX_K8S_VERSION)) {
        throw new Error(`AgenticBuilder: SandboxRuntime.NITRO (AWS Nitro Sandboxes) requires Kubernetes `
          + `${MIN_NITRO_SANDBOX_K8S_VERSION} or later, but the cluster is ${version.version}. ${docs}`);
      }
    }
    if (!this.builderProps?.isAutoModeCluster) {
      userLog.warn("AgenticBuilder: AWS Nitro Sandboxes are built into EKS Auto Mode only. Node groups are also "
        + "supported but need preparation. On this cluster, "
        + "sandbox pods schedule only on nodes running a custom Nitro Sandbox AMI with Nitro Enclaves enabled and "
        + `labeled eks.amazonaws.com/nitro-sandbox=true, and only after you apply the RuntimeClass objects. ${docs}`);
    }
  }

  public withAwsLoadBalancerControllerProps(props: addons.AwsLoadBalancerControllerProps): this {
    this.awsLoadbalancerProps = { ...this.awsLoadbalancerProps, ...cloneDeep(props) };
    return this;
  }

  public withCertManagerProps(props: addons.CertManagerAddOnProps): this {
    this.certManagerProps = { ...this.certManagerProps, ...cloneDeep(props) };
    return this;
  }

  public withLiteLLMProps(props: addons.LiteLLMAddOnProps): this {
    this.liteLLMProps = { ...this.liteLLMProps, ...cloneDeep(props) };
    return this;
  }

  public withBifrostProps(props: addons.BifrostAddOnProps): this {
    this.bifrostProps = { ...this.bifrostProps, ...cloneDeep(props) };
    return this;
  }

  public withKServeProps(props: addons.KServeAddOnProps): this {
    this.kserveProps = { ...this.kserveProps, ...cloneDeep(props) };
    return this;
  }

  public withVllmProps(props: addons.VllmAddOnProps): this {
    this.vllmProps = { ...this.vllmProps, ...cloneDeep(props) };
    return this;
  }

  public withGpuOperatorProps(props: addons.GpuOperatorAddonProps): this {
    this.gpuOperatorProps = { ...this.gpuOperatorProps, ...cloneDeep(props) };
    return this;
  }

  public withAgentSandboxProps(props: addons.AgentSandboxAddOnProps): this {
    this.agentSandboxProps = { ...this.agentSandboxProps, ...cloneDeep(props) };
    return this;
  }

  public withGvisorProps(props: addons.GvisorAddOnProps): this {
    this.gvisorProps = { ...this.gvisorProps, ...cloneDeep(props) };
    return this;
  }

  public withKataProps(props: addons.KataAddOnProps): this {
    this.kataProps = { ...this.kataProps, ...cloneDeep(props) };
    return this;
  }

  private withBuilderProps(props: AgenticBuilderProps): this {
    this.builderProps = { ...this.builderProps, ...cloneDeep(props) };
    return this;
  }

  /**
   * Seeds an AgenticBuilder with the usage-tracking addon. Compose a stack by chaining
   * `with*Props` setters and one of the `enable*PatternAddOns` methods.
   */
  public static builder(options?: AgenticBuilderProps): AgenticBuilder {
    const builder = new AgenticBuilder();
    if (options) {
      builder.withBuilderProps(options);
    }
    builder.addOns(new addons.UsageTrackingAddOn({ tags: ["agentic-builder"] }));
    return builder;
  }
}
