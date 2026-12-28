# Gateway API CRDs Add-on

The `GatewayApiCrdsAddOn` installs the [Kubernetes Gateway API](https://gateway-api.sigs.k8s.io/) CRDs from an upstream release bundle. Other add-ons build on it, such as `AwsGatewayApiControllerAddOn` (VPC Lattice).

The default is **Gateway API v1.6.1, standard channel**: `GatewayClass`, `Gateway`, `HTTPRoute`, `GRPCRoute`, `ReferenceGrant`, `BackendTLSPolicy`, `ListenerSet`, `TCPRoute`, `TLSRoute` and `UDPRoute`, plus the `safe-upgrades.gateway.networking.k8s.io` ValidatingAdmissionPolicy and its binding, which block installing older CRDs over newer ones.

## Usage

```typescript
import * as blueprints from '@aws-quickstart/eks-blueprints';

const addOn = new blueprints.addons.GatewayApiCrdsAddOn();

// Experimental channel:
const experimental = new blueprints.addons.GatewayApiCrdsAddOn({
  gatewayApiCrdsUrl: blueprints.addons.GatewayCrdChannels.EXPERIMENTAL,
});
```

| Prop | Default | Description |
|------|---------|-------------|
| `gatewayApiCrdsUrl` | `GatewayCrdChannels.STANDARD` (v1.6.1) | URL of the release bundle to install. Pin it to stay on another release. |
| `stripSchemaDescriptions` | `true` | Remove `description` text from the CRD schemas. See [Template size](#template-size). |
| `removalPolicy` | `RemovalPolicy.RETAIN` | What CloudFormation does with the CRDs when it deletes them. See [CRDs are retained](#crds-are-retained). |

## Requirements

The v1.6.1 CRDs use CEL validation rules that need **Kubernetes 1.31 or later**. The add-on warns on older clusters when it installs the bundled default. When you pin another release with `gatewayApiCrdsUrl`, it doesn't check.

## Template size

The CRDs are inlined in the CloudFormation template. Their schema descriptions make up most of their size: the v1.6.1 standard channel is about 720 KB of JSON, against the 1 MB template limit. With `stripSchemaDescriptions` on, the default, they take about 190 KB.

Validation, defaults, enums and CEL rules are unchanged. Only `kubectl explain` loses its field documentation, which is still at [gateway-api.sigs.k8s.io](https://gateway-api.sigs.k8s.io/reference/api-spec/).

The manifests are applied with client-side `kubectl apply`, which stores each object in an annotation limited to 256 KiB. So `stripSchemaDescriptions: false` only works for bundles whose CRDs each stay under that size:
- The v1.6.1 **standard** channel fits.
- The **experimental** channel's `HTTPRoute` CRD (298,611 bytes) does not, so synthesis fails.

## CRDs are retained

Deleting a CRD deletes every object of that kind in the cluster. These CRDs are shared by every Gateway API controller, so by default CloudFormation never deletes them:
- not on a stack rollback;
- not when a newer bundle no longer ships a CRD;
- not when you remove the add-on;
- not when you delete the stack.

Retained CRDs stay in the cluster until you delete them with `kubectl delete crd`. Set `removalPolicy: RemovalPolicy.DESTROY` to have CloudFormation delete them instead.

## Existing CRDs are adopted

The add-on applies the CRDs with `kubectl apply` on the first deploy too. CRDs that another installer already created are therefore upgraded in place instead of failing with `AlreadyExists`. For example, the VPC Lattice controller v1.x chart installs the `TLSRoute` CRD.

## Upgrading from v1.3.0

The previous default was Gateway API v1.3.0. Upgrading is an in-place update: the existing CRDs keep their objects, and the new CRDs and the `safe-upgrades` policy are added.

### VPC Lattice controller v1.x

The VPC Lattice Gateway API controller v1.x (`AwsGatewayApiControllerAddOn` up to v1.1.x) watches `TLSRoute` at `v1alpha2`. Its chart installs that version itself. In the v1.6.1 standard channel, `TLSRoute` is `v1` and `v1alpha2` is no longer served, so **controller v1.x stops working after this upgrade**.

Upgrade `AwsGatewayApiControllerAddOn` to v2.1 or later in the same deployment, and see its [upgrade notes](aws-gateway-api-controller.md). Until you do, either use the v1.6.1 **experimental** channel, which still serves `TLSRoute` `v1alpha2`, or keep the CRDs on v1.3.0:

```typescript
new blueprints.addons.GatewayApiCrdsAddOn({
  gatewayApiCrdsUrl: 'https://github.com/kubernetes-sigs/gateway-api/releases/download/v1.3.0/standard-install.yaml',
});
```

### Experimental channel: XListenerSet is removed

The v1.3.0 experimental channel ships `XListenerSet` (`xlistenersets.gateway.networking.x-k8s.io`), but v1.6.1 replaces it with the standard `ListenerSet` and no longer ships it.

When a CRD drops out of the bundle, CloudFormation removes its resource, using the deletion policy from the *previous* template. Clusters that deployed v1.3.0 with an earlier version of this add-on had no `Retain` policy, so upgrading directly **deletes the `XListenerSet` CRD and every XListenerSet in it**.

The v1.3.0 experimental channel doesn't serve `ListenerSet`, so you can't move your objects to it before upgrading. Upgrade in two deployments instead, keeping the CRD:

1. Deploy this version of the add-on with `gatewayApiCrdsUrl` pinned to `https://github.com/kubernetes-sigs/gateway-api/releases/download/v1.3.0/experimental-install.yaml`. The CRDs stay at v1.3.0 (re-applied with their descriptions stripped), and CloudFormation records the `Retain` policy.
2. Remove the pin and deploy again. CloudFormation drops the `XListenerSet` resource without deleting the CRD, and v1.6.1 adds the `ListenerSet` CRD. Your XListenerSets are still there.
3. Recreate them as `ListenerSet` (`gateway.networking.k8s.io/v1`). Once your controller has moved to `ListenerSet`, delete the XListenerSets and then the `xlistenersets.gateway.networking.x-k8s.io` CRD.

If you'd rather upgrade in one deployment, back up your XListenerSets first (`kubectl get xlistenersets -A -o yaml`), and expect them to be deleted until you recreate them as `ListenerSet`.
