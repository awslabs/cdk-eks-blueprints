# ELB for Envoy Remote Infrastructure Provider Add-on

The `ElbEnvoyRemoteInfraProviderAddOn` runs [Envoy Gateway](https://gateway.envoyproxy.io/) with its data plane on AWS-managed Envoy proxies ([Elastic Load Balancing for Envoy](https://docs.aws.amazon.com/elasticloadbalancing/latest/elbproxy/)) instead of Envoy pods in your cluster. It uses [`aws/elb-envoy-remote-infra-provider`](https://github.com/aws/elb-envoy-remote-infra-provider).

- **What stays the same:** Envoy Gateway still translates Gateway API resources into Envoy configuration.
- **What the provider does:** it runs as a native sidecar in the Envoy Gateway pod and creates one AWS proxy for each Gateway that has an `ELBProxyConfiguration` attached.
- **How traffic flows:** each proxy gets its configuration from Envoy Gateway over xDS and sends traffic directly to pod IPs.

## What it installs

- The provider Helm chart (`oci://public.ecr.aws/aws-elb-proxy/elb-envoy-remote-infra-provider-chart`, default `1.0.1`). It contains the `ELBProxyConfiguration` CRD and the sidecar RBAC.
- Envoy Gateway's own CRDs (`gateway.envoyproxy.io`), from the Envoy Gateway release's `envoy-gateway-crds.yaml`.
  - They're applied as manifests in a nested stack, not with the `gateway-crds-helm` chart: that chart's Helm release Secret is over Kubernetes' 1 MiB limit, so `helm install` fails. Upstream applies the chart's output with `kubectl apply --server-side` for the same reason.
  - Schema descriptions are stripped, as `GatewayApiCrdsAddOn` does, so the largest CRD (`EnvoyProxy`) fits the 256 KiB client-side apply limit. `kubectl explain` loses its field docs for these CRDs.
  - They're retained: removing the add-on or a failed deployment doesn't delete them or your Envoy Gateway objects.
- Envoy Gateway (`oci://docker.io/envoyproxy/gateway-helm`, default `v1.10.0`, installed with `skipCrds`) in `envoy-gateway-system`.
  - It is configured as a remote infrastructure provider over a Unix socket, with leader election disabled as upstream requires.
  - The sidecar is added through Envoy Gateway's Helm values; the optional webhook isn't used.
- The upstream controller IAM policy, granted to the `envoy-gateway` service account through EKS Pod Identity.
  - Write access is scoped to resources tagged `gateway.elbproxy.aws/managed-by`.
  - The one exception is ingress rules on node security groups tagged `kubernetes.io/cluster/<cluster-name>`.

## Usage

```typescript
import * as blueprints from '@aws-quickstart/eks-blueprints';

const addOns = [
  new blueprints.addons.EksPodIdentityAgentAddOn(),
  new blueprints.addons.GatewayApiCrdsAddOn(),   // Gateway API v1.6.1 CRDs
  new blueprints.addons.ElbEnvoyRemoteInfraProviderAddOn({
    defaultTags: { team: "platform" },
  }),
];

blueprints.EksBlueprint.builder()
  .version(eks.KubernetesVersion.V1_34)
  .addOns(...addOns)
  .build(app, 'elb-envoy-blueprint');
```

| Prop | Default | Description |
|------|---------|-------------|
| `version` | `1.0.1` | Provider chart version (1.0.1 or later: the 1.0.0 chart can't be installed through CDK). The sidecar image tag defaults to `v<version>`. |
| `envoyGatewayVersion` | `v1.10.0` | Envoy Gateway chart version. Upgrade it together with `version`, following the [compatibility matrix](https://github.com/aws/elb-envoy-remote-infra-provider/blob/main/docs/compatibility.md). |
| `envoyGatewayNamespace` | `envoy-gateway-system` | Namespace Envoy Gateway runs in. |
| `envoyGatewayCrdsUrl` | Envoy Gateway release `envoy-gateway-crds.yaml` | Envoy Gateway CRD bundle. Only `gateway.envoyproxy.io` CRDs are applied from it. |
| `envoyGatewayValues` | `{}` | Extra Envoy Gateway Helm values, deep-merged over the generated ones. |
| `defaultTags` | none | Tags added to every AWS resource the controller creates (`--default-tags`). |
| `sidecarExtraArgs` | `[]` | Extra sidecar flags. |
| `imageTag` | `v<version>` | Sidecar image tag. |
| `values` | `{}` | Provider chart values. |

## Requirements

- EKS 1.34 to 1.37, with EC2 nodes in the cluster VPC.
- Pod IPs routable in the VPC (Amazon VPC CNI). Overlay CNIs aren't supported.
- `EksPodIdentityAgentAddOn`. It is built in on Auto Mode.
- `GatewayApiCrdsAddOn` with Gateway API v1.6 or later, which is its default. The controller watches `TCPRoute`, `TLSRoute`, `UDPRoute` and `ListenerSet` at v1, so all of them must be installed. If you override `gatewayApiCrdsUrl`, keep it at v1.6+.
- Envoy Gateway access logs must be disabled or sent to an OpenTelemetry/ALS sink, because file sinks are rejected. Global rate limiting isn't supported; local rate limiting is.

## Exposing a Gateway

The add-on creates no proxies or listeners by itself. Exposure is decided per `ELBProxyConfiguration`, through `networkConfiguration.ipConfiguration.ipAddressingConfiguration`: `internal` or `internet-facing`. Use `internal` unless the Gateway really serves the public internet. Changing this value later replaces the proxy, and the proxy gets a new address. See [Getting Started](https://github.com/aws/elb-envoy-remote-infra-provider/blob/main/docs/examples/getting_started.md).

## Uninstalling

Follow this order while the controller is still running, so it can remove the AWS proxies and security groups:

1. Delete your Gateways and wait until they're gone (`kubectl get gateways -A`).
2. Run `kubectl delete elbproxyconfigurations -A --all`. Each one has a finalizer that only the controller removes.
3. Destroy the stack, or remove the add-on.
