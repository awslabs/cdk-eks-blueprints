import { Construct } from "constructs";
import { ClusterAddOn, ClusterInfo } from "../../spi";
import { loadExternalYaml, supportsALL } from "../../utils";

/**
 * User provided options for the agent-sandbox addon.
 */
export interface AgentSandboxAddOnProps {
  /**
   * agent-sandbox release to install (GitHub release tag). Pins the manifest asset URL.
   * @default "v1.0.12"
   */
  version?: string;

  /**
   * Install the extensions bundle (warm pools, `SandboxClaim`, …) in addition to the core
   * controller + CRD. Applies `sandbox-with-extensions.yaml` instead of `sandbox.yaml`.
   * @default true
   */
  withExtensions?: boolean;

  /**
   * Override the full manifest URL. When set, {@link version}/{@link withExtensions} are ignored.
   */
  manifestUrl?: string;

}

const defaultProps: Required<Omit<AgentSandboxAddOnProps, "manifestUrl">> = {
  version: "v1.0.12",
  withExtensions: true,
};

/**
 * agent-sandbox addon.
 *
 * Installs the Kubernetes SIG agent-sandbox controller and `Sandbox` CRD
 * (`sandboxes.agents.x-k8s.io`, API `agents.x-k8s.io/v1beta1`; `v1alpha1` was removed in
 * v1.0.0), the purpose-built orchestration layer for isolated agent
 * runtimes / untrusted LLM-generated code. With `withExtensions` (default) it also installs
 * warm pools and `SandboxClaim` for fast agent cold-start.
 *
 * The upstream Helm chart (`helm/` in the repo) is not published to any chart registry and
 * is installed only from a source checkout, so this addon applies the released `kubectl`
 * manifests (the install path in every release's notes). The manifests create the
 * `agent-sandbox-system` namespace, the CRDs and the controller. The optional
 * `sandbox-router` is not included.
 *
 * agent-sandbox delegates kernel isolation to a RuntimeClass named in the Sandbox
 * `podTemplate`. Choose one of:
 *  - {@link GvisorAddOn}: runs on any EC2 node.
 *  - {@link KataAddOn}: a hardware-VM tier.
 *  - On EKS Auto Mode, AWS Nitro Sandboxes (`isolated-sandbox` / `confidential-sandbox`). These
 *    are built in on Kubernetes 1.36+, with nothing to install.
 *
 * @see https://github.com/kubernetes-sigs/agent-sandbox
 * @see https://github.com/kubernetes-sigs/agent-sandbox/tree/main/examples/nitro-eks-sandbox
 */
@supportsALL
export class AgentSandboxAddOn implements ClusterAddOn {

  readonly options: AgentSandboxAddOnProps;

  constructor(props?: AgentSandboxAddOnProps) {
    this.options = { ...defaultProps, ...props };
  }

  deploy(clusterInfo: ClusterInfo): void {
    const cluster = clusterInfo.cluster;

    const asset = this.options.withExtensions ? "sandbox-with-extensions.yaml" : "sandbox.yaml";
    const url = this.options.manifestUrl
      ?? `https://github.com/kubernetes-sigs/agent-sandbox/releases/download/${this.options.version}/${asset}`;

    const docs = loadExternalYaml(url)
      .filter((manifest: Record<string, any>) => manifest && manifest.metadata && manifest.metadata.name);

    // Each document becomes its own KubernetesManifest (the bundle is too large for one), and
    // CloudFormation creates them in parallel. Namespaced objects must wait for the Namespace.
    const isNamespace = (m: Record<string, any>) => m.kind === "Namespace";
    const namespaces = docs.filter(isNamespace).map((manifest: Record<string, any>) =>
      cluster.addManifest(`agent-sandbox-namespace-${manifest.metadata.name}`, manifest));

    docs.filter((m: Record<string, any>) => !isNamespace(m)).forEach((manifest: Record<string, any>) => {
      const kind = (manifest.kind ?? "resource").toLowerCase();
      const resource = cluster.addManifest(`agent-sandbox-${kind}-${manifest.metadata.name}`, manifest);
      namespaces.forEach((ns: Construct) => resource.node.addDependency(ns));
    });
  }

}
