import { CustomResource, Duration, NestedStack, RemovalPolicy } from "aws-cdk-lib";
import { ICluster, KubernetesManifest } from "aws-cdk-lib/aws-eks";
import * as iam from "aws-cdk-lib/aws-iam";
import { Construct } from "constructs";
import { merge } from "ts-deepmerge";
import { ClusterInfo, Values } from "../../spi";
import * as utils from "../../utils";
import { EksPodIdentityAgentAddOn } from "../eks-pod-identity-agent";
import { GatewayApiCrdsAddOn, stripCrdSchemaDescriptions } from "../gateway-api-crds";
import { HelmAddOn, HelmAddOnProps, HelmAddOnUserProps } from "../helm-addon";
import { elbEnvoyControllerPolicyDocument } from "./iam";

export * from "./iam";

/**
 * Name of the native sidecar container (and the socket volume prefix).
 */
const SIDECAR = "elb-envoy-remote-infra-provider";
const SOCKET_DIR = "/var/run/elb-envoy-remote-infra-provider";
const SOCKET_PATH = `${SOCKET_DIR}/server.sock`;
const SOCKET_VOLUME = "elb-envoy-remote-infra-provider-socket";
const PROBE = ["/usr/local/bin/elb-envoy-remote-infra-provider", "probe", `--socket=${SOCKET_PATH}`];

/** Client-side `kubectl apply` stores the object in an annotation capped at 256 KiB. */
const MAX_APPLIED_MANIFEST_BYTES = 262144;

/**
 * Configuration options for the add-on.
 */
export interface ElbEnvoyRemoteInfraProviderAddOnProps extends HelmAddOnUserProps {
  /**
   * Envoy Gateway Helm chart version. Controller v1.0.1 is built and tested against
   * Envoy Gateway v1.10. Upgrade both together, following the upstream compatibility matrix.
   * @default "v1.10.0"
   */
  envoyGatewayVersion?: string;

  /**
   * Namespace Envoy Gateway runs in. The sidecar runs as Envoy Gateway's service account here.
   * @default "envoy-gateway-system"
   */
  envoyGatewayNamespace?: string;

  /**
   * Extra Envoy Gateway Helm values, deep-merged over the remote-infrastructure config
   * and the sidecar definition this addon generates.
   */
  envoyGatewayValues?: Values;

  /**
   * URL of Envoy Gateway's CRD bundle. Only `gateway.envoyproxy.io` CRDs are applied from it.
   * @default `https://github.com/envoyproxy/gateway/releases/download/${envoyGatewayVersion}/envoy-gateway-crds.yaml`
   */
  envoyGatewayCrdsUrl?: string;

  /**
   * Sidecar controller image tag.
   * @default `v${version}` (the provider chart version)
   */
  imageTag?: string;

  /**
   * Tags the controller adds to every AWS resource it creates (`--default-tags`).
   */
  defaultTags?: { [key: string]: string };

  /**
   * Extra sidecar flags, e.g. `["--log-level=debug"]`.
   */
  sidecarExtraArgs?: string[];

  /**
   * Timeout for each Helm install.
   * @default Duration.minutes(10)
   */
  helmChartTimeout?: Duration;
}

const defaultProps: HelmAddOnProps & ElbEnvoyRemoteInfraProviderAddOnProps = {
  name: "elb-envoy-remote-infra-provider",
  namespace: "elb-envoy-remote-infra-provider-system",
  chart: "elb-envoy-remote-infra-provider-chart",
  version: "1.0.1",
  release: "elb-envoy-remote-infra-provider",
  repository: "oci://public.ecr.aws/aws-elb-proxy/elb-envoy-remote-infra-provider-chart",
  envoyGatewayVersion: "v1.10.0",
  envoyGatewayNamespace: "envoy-gateway-system",
  values: {},
};

/**
 * ELB for Envoy remote infrastructure provider.
 *
 * Runs Envoy Gateway's data plane on AWS-managed Envoy proxies (Elastic Load Balancing for
 * Envoy) instead of Envoy pods in the cluster. Envoy Gateway still translates Gateway API
 * resources into xDS. The provider runs as a native sidecar in the Envoy Gateway pod and
 * creates one AWS proxy per Gateway that has an `ELBProxyConfiguration` attached. It also
 * manages the proxy's subnets and security groups, and publishes the proxy DNS name as the
 * Gateway address.
 *
 * This addon installs:
 *  - the provider chart (the `ELBProxyConfiguration` CRD and sidecar RBAC);
 *  - Envoy Gateway's own CRDs (from its release's `envoy-gateway-crds.yaml`, descriptions
 *    stripped, retained), then Envoy Gateway with `skipCrds`,
 *    configured as a remote infrastructure provider (leader election off, as upstream
 *    requires), with the sidecar injected through its Helm values rather than the optional
 *    webhook;
 *  - the upstream controller IAM policy, granted to Envoy Gateway's service account through
 *    EKS Pod Identity.
 *
 * Exposure: the addon creates no proxies or listeners. Each `ELBProxyConfiguration` chooses
 * `internal` or `internet-facing` (`networkConfiguration.ipConfiguration.ipAddressingConfiguration`).
 * Use `internal` unless the Gateway really serves the public internet.
 *
 * Requirements:
 *  - EKS 1.34–1.37, with EC2 nodes in the cluster VPC.
 *  - {@link GatewayApiCrdsAddOn} with Gateway API v1.6+ (its default), standard or
 *    experimental channel. The controller watches TCPRoute, TLSRoute, UDPRoute and
 *    ListenerSet at v1, so all of them must be installed.
 *  - Pod IPs routable in the VPC (Amazon VPC CNI); overlay CNIs are not supported.
 *  - The EKS Pod Identity Agent (`EksPodIdentityAgentAddOn`), which is built in on Auto Mode.
 *  - Envoy Gateway access logs disabled, or sent to an OpenTelemetry/ALS sink (file sinks are
 *    rejected). Global rate limiting is not supported.
 *
 * Uninstall order matters: delete Gateways, then `ELBProxyConfiguration`s, while the
 * controller is still running, so it can remove the AWS proxies and security groups.
 *
 * @see https://github.com/aws/elb-envoy-remote-infra-provider
 */
@utils.supportsALL
export class ElbEnvoyRemoteInfraProviderAddOn extends HelmAddOn {

  readonly options: ElbEnvoyRemoteInfraProviderAddOnProps;

  constructor(props?: ElbEnvoyRemoteInfraProviderAddOnProps) {
    super({ ...defaultProps, ...props });
    this.options = this.props as ElbEnvoyRemoteInfraProviderAddOnProps;
  }

  // Gateway API CRDs come from GatewayApiCrdsAddOn (shared by every Gateway API controller in
  // the cluster); Envoy Gateway's chart is installed with skipCrds so it doesn't fight over them.
  @utils.dependable(GatewayApiCrdsAddOn.name, EksPodIdentityAgentAddOn.name)
  deploy(clusterInfo: ClusterInfo): Promise<Construct> {
    const cluster = clusterInfo.cluster;
    const egNamespace = this.options.envoyGatewayNamespace!;
    const timeout = this.options.helmChartTimeout ?? Duration.minutes(10);

    // The provider chart binds RBAC to Envoy Gateway's service account in this namespace,
    // so create it up front instead of letting the Envoy Gateway chart create it later.
    const egNs = utils.createNamespace(egNamespace, cluster, true);

    // Controller IAM, granted to Envoy Gateway's service account (the sidecar shares it).
    // Pod Identity is used because the Envoy Gateway chart creates the service account and
    // has no value for IRSA annotations.
    const policy = new iam.ManagedPolicy(cluster, "elb-envoy-remote-infra-provider-policy", {
      document: elbEnvoyControllerPolicyDocument(cluster, cluster.clusterName),
    });
    const association = utils.podIdentityAssociationWithPolicies(cluster, "envoy-gateway", egNamespace, policy);
    association.node.addDependency(egNs);

    const providerValues = merge(
      { envoyGatewayNamespace: egNamespace, rbac: { serviceAccountName: "envoy-gateway" } },
      this.options.values ?? {},
    );
    const providerChart = this.addHelmChart(clusterInfo, providerValues, true, true, timeout);
    providerChart.node.addDependency(egNs);

    // Envoy Gateway's own CRDs only (EnvoyProxy, BackendTrafficPolicy, ...). Gateway API CRDs
    // are left to GatewayApiCrdsAddOn, as upstream documents for clusters that already have them.
    const egCrds = this.applyEnvoyGatewayCrds(cluster);
    egCrds.node.addDependency(egNs);

    const egChart = cluster.addHelmChart("envoy-gateway", {
      chart: "gateway-helm",
      repository: "oci://docker.io/envoyproxy/gateway-helm",
      version: this.options.envoyGatewayVersion!,
      release: "eg",
      namespace: egNamespace,
      createNamespace: false,
      skipCrds: true,
      wait: true,
      timeout,
      values: merge(this.envoyGatewayValues(clusterInfo, egNamespace), this.options.envoyGatewayValues ?? {}),
    });
    // The sidecar needs its RBAC and credentials, and Envoy Gateway its CRDs, before it starts.
    egChart.node.addDependency(egCrds);
    egChart.node.addDependency(providerChart);
    egChart.node.addDependency(association);

    return Promise.resolve(egChart);
  }

  /**
   * Applies Envoy Gateway's CRDs as retained manifests in their own nested stack.
   *
   * Not through the `gateway-crds-helm` chart: its release Secret is over Kubernetes' 1 MiB
   * limit, so `helm install` fails (upstream applies it with `kubectl apply --server-side`).
   * Schema descriptions are stripped so the largest CRD (EnvoyProxy) fits the 256 KiB
   * client-side apply annotation, and the nested stack keeps ~450 KB out of the parent template.
   */
  private applyEnvoyGatewayCrds(cluster: ICluster): NestedStack {
    const url = this.options.envoyGatewayCrdsUrl
      ?? `https://github.com/envoyproxy/gateway/releases/download/${this.options.envoyGatewayVersion}/envoy-gateway-crds.yaml`;
    const crds = utils.loadExternalYaml(url)
      .filter((doc: any) => doc?.kind === "CustomResourceDefinition" && doc.spec?.group === "gateway.envoyproxy.io");
    if (crds.length === 0) {
      throw new Error(`ElbEnvoyRemoteInfraProviderAddOn: no gateway.envoyproxy.io CRDs found in ${url}.`);
    }
    const stack = new NestedStack(cluster.stack, "envoy-gateway-crds");
    for (const crd of crds) {
      const body = stripCrdSchemaDescriptions(crd);
      const size = Buffer.byteLength(JSON.stringify(body));
      if (size > MAX_APPLIED_MANIFEST_BYTES) {
        throw new Error(`ElbEnvoyRemoteInfraProviderAddOn: CRD ${crd.metadata.name} is ${size} bytes as JSON, `
          + `over the ${MAX_APPLIED_MANIFEST_BYTES}-byte limit on the last-applied-configuration annotation.`);
      }
      const manifest = new KubernetesManifest(stack, `crd-${crd.metadata.name}`, { cluster, manifest: [body], overwrite: true });
      // Deleting a CRD deletes every object of that kind; never let CloudFormation do it.
      (manifest.node.defaultChild as CustomResource).applyRemovalPolicy(RemovalPolicy.RETAIN);
    }
    return stack;
  }

  /**
   * Envoy Gateway Helm values: remote infrastructure over a Unix socket, leader election off,
   * and the provider as a native sidecar. Mirrors upstream `k8s/envoy-gateway-values.yaml`.
   */
  private envoyGatewayValues(clusterInfo: ClusterInfo, egNamespace: string): Values {
    const cluster = clusterInfo.cluster;
    const args = [
      `--server-socket-path=${SOCKET_PATH}`,
      `--cluster-name=${cluster.clusterName}`,
      `--aws-region=${cluster.stack.region}`,
      `--aws-vpc-id=${cluster.vpc.vpcId}`,
    ];
    const tags = this.options.defaultTags ?? {};
    if (Object.keys(tags).length > 0) {
      args.push(`--default-tags=${Object.entries(tags).map(([k, v]) => `${k}=${v}`).join(",")}`);
    }
    args.push(...(this.options.sidecarExtraArgs ?? []));

    const socketMount = { name: SOCKET_VOLUME, mountPath: SOCKET_DIR };

    return {
      config: {
        envoyGateway: {
          gateway: { controllerName: "gateway.envoyproxy.io/gatewayclass-controller" },
          provider: {
            type: "Custom",
            custom: {
              resource: { type: "Kubernetes", kubernetes: { leaderElection: { disable: true } } },
              infrastructure: { type: "Remote", remote: { service: { unix: { path: SOCKET_PATH } } } },
            },
          },
        },
      },
      deployment: {
        pod: {
          extraVolumes: [{ name: SOCKET_VOLUME, emptyDir: {} }],
          extraVolumeMounts: [socketMount],
          initContainers: [{
            name: SIDECAR,
            image: `public.ecr.aws/aws-elb-proxy/elb-envoy-remote-infra-provider:${this.options.imageTag ?? `v${this.options.version}`}`,
            imagePullPolicy: "IfNotPresent",
            restartPolicy: "Always",
            args,
            env: [
              { name: "ENVOY_GATEWAY_NAMESPACE", value: egNamespace },
              { name: "POD_NAMESPACE", valueFrom: { fieldRef: { fieldPath: "metadata.namespace" } } },
            ],
            resources: {
              requests: { cpu: "100m", memory: "64Mi" },
              limits: { cpu: "500m", memory: "128Mi" },
            },
            securityContext: {
              allowPrivilegeEscalation: false,
              capabilities: { drop: ["ALL"] },
              privileged: false,
              runAsNonRoot: true,
              runAsUser: 65532,
              runAsGroup: 65532,
            },
            startupProbe: { exec: { command: PROBE }, periodSeconds: 1, failureThreshold: 30 },
            readinessProbe: { exec: { command: PROBE }, periodSeconds: 10 },
            livenessProbe: { exec: { command: PROBE }, initialDelaySeconds: 10, periodSeconds: 15 },
            volumeMounts: [
              socketMount,
              // Envoy Gateway's certs volume: the sidecar watches it for rotation.
              { name: "certs", mountPath: "/tmp/certs", readOnly: true },
            ],
          }],
        },
      },
    };
  }
}
