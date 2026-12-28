# AWS Gateway API Controller Add-on

This add-on installs the [AWS Gateway API Controller](https://www.gateway-api-controller.eks.aws.dev/latest/) in your cluster to enable Amazon VPC Lattice service networking capabilities.

The AWS Gateway API Controller watches for Gateway API resources (Gateway, HTTPRoute, etc) and provisions corresponding Amazon VPC Lattice resources to enable service networking across multiple clusters and VPCs.

## Usage

```typescript
import * as cdk from 'aws-cdk-lib';
import * as blueprints from '@aws-quickstart/eks-blueprints';

const addOns = [
    new blueprints.addons.GatewayApiCrdsAddOn(),
    new blueprints.addons.AwsGatewayApiControllerAddOn(),
];

const blueprint = blueprints.EksBlueprint.builder()
    .addOns(...addOns)
    .build();
```

## Configuration Options

| Environment Variable               | Type   | Default     | Description |
|-----------------------------------|--------|-------------|-------------|
| `logLevel`                         | string | `"info"`    | When set as "debug", the AWS Gateway API Controller will emit debug level logs. |
| `defaultServiceNetwork`           | string | `""`        | When set as a non-empty value, creates a service network with that name. The created service network will be also associated with cluster VPC. |
| `enableServiceNetworkOverride`    | string | `"false"`   | When set as "true", the controller will run in "single service network" mode that will override all gateways to point to default service network, instead of searching for service network with the same name. Can be used for small setups and conformance tests.|
| `webhookEnabled`                  | string | `"false"`   | When set as "true", the controller will start the webhook listener responsible for pod readiness gate injection (see pod-readiness-gates.md). This is disabled by default for deploy.yaml because the controller will not start successfully without the TLS certificate for the webhook in place. While this can be fixed by running scripts/gen-webhook-cert.sh, it requires manual action. The webhook is enabled by default for the Helm install as the Helm install will also generate the necessary certificate. |
| `disableTaggingServiceApi`        | string | `"false"`   | When set as "true", the controller will not use the AWS Resource Groups Tagging API. The Resource Groups Tagging API is only available on the public internet and customers using private clusters will need to enable this feature. When enabled, the controller will use VPC Lattice APIs to lookup tags which are not as performant and requires more API calls. The Helm chart sets this value to "false" by default. |
| `routeMaxConcurrentReconciles`    | int    | `1`         | Maximum number of concurrently running reconcile loops per route type (HTTP, GRPC, TLS). |


## IAM Permissions

The add-on creates an IAM role with the following permissions:

```json
{
    "Version": "2012-10-17", 
    "Statement": [
        {
            "Effect": "Allow",
            "Action": [
                "vpc-lattice:*",
                "ec2:DescribeVpcs",
                "ec2:DescribeSubnets",
                "ec2:DescribeTags",
                "ec2:DescribeSecurityGroups",
                "logs:CreateLogDelivery",
                "logs:GetLogDelivery", 
                "logs:DescribeLogGroups",
                "logs:PutResourcePolicy",
                "logs:DescribeResourcePolicies",
                "logs:UpdateLogDelivery",
                "logs:DeleteLogDelivery",
                "logs:ListLogDeliveries",
                "tag:GetResources",
                "firehose:TagDeliveryStream",
                "s3:GetBucketPolicy",
                "s3:PutBucketPolicy",
                "tag:TagResources",
                "tag:UntagResources",
                "acm:ListCertificates"
            ],
            "Resource": "*"
        },
        {
            "Effect": "Allow",
            "Action": "iam:CreateServiceLinkedRole",
            "Resource": "arn:aws:iam::*:role/aws-service-role/vpc-lattice.amazonaws.com/AWSServiceRoleForVpcLattice",
            "Condition": {
                "StringLike": {
                    "iam:AWSServiceName": "vpc-lattice.amazonaws.com"
                }
            }
        },
        {
            "Effect": "Allow", 
            "Action": "iam:CreateServiceLinkedRole",
            "Resource": "arn:aws:iam::*:role/aws-service-role/delivery.logs.amazonaws.com/AWSServiceRoleForLogDelivery",
            "Condition": {
                "StringLike": {
                    "iam:AWSServiceName": "delivery.logs.amazonaws.com"
                }
            }
        }
    ]
}
```

## Functionality

The add-on:
- Installs the AWS Gateway API Controller using Helm 
    - Note: Depends on GatewayApiCrdsAddOn
- Creates necessary IAM roles and service accounts
- Configures VPC Lattice service networking
- Enables Gateway API resources (Gateway, HTTPRoute)
- Manages VPC Lattice target groups and health checks

## Upgrading from controller v1.x to v2.3.0

The add-on now installs controller **v2.3.0** (previously v1.1.4), and `GatewayApiCrdsAddOn` now installs **Gateway API v1.6.1** (previously v1.3.0). Controller v2.1 and later is built against Gateway API v1.5. It needs `TLSRoute` at `gateway.networking.k8s.io/v1`, which the v1.6.1 standard CRDs provide. Controller v1.1.4 watches `TLSRoute` at `v1alpha2`, which its own chart installs. The v1.6.1 standard `TLSRoute` doesn't serve `v1alpha2`, so v1.1.4 stops working once `GatewayApiCrdsAddOn` is on v1.6.1: upgrade both add-ons in the same deployment.

Upstream guides: [v2.0 to v2.1](https://www.gateway-api-controller.eks.aws.dev/latest/guides/upgrading-v2-0-x-to-v2-1-y/) and [ReferenceGrant upgrade](https://www.gateway-api-controller.eks.aws.dev/latest/api-types/reference-grant/#upgrading).

**Before you deploy:**

1. **Back up your Gateway API objects**, in particular TLSRoutes:
   ```bash
   kubectl get gateways,httproutes,grpcroutes,tlsroutes -A -o yaml > gateway-api-backup.yaml
   ```
2. **Check the Kubernetes version.** It must be 1.31 or later: the v1.5+ TLSRoute CRD uses CEL rules that need 1.31.
3. **Add ReferenceGrants for cross-namespace `backendRefs`.** Since v2.3, routes on HTTPRoute, GRPCRoute or TLSRoute that point at a Service or ServiceImport in another namespace, with no permitting `ReferenceGrant` in the target namespace, get `ResolvedRefs=False` (`RefNotPermitted`) and receive **no traffic**. If you're already on v2.2, you can find them with:
   ```bash
   kubectl get events -A --field-selector reason=CrossNamespaceRefNotPermitted
   ```
4. **Check listener `allowedRoutes`.** Since v2.0, the controller enforces Gateway listener `allowedRoutes`. The Gateway API default is `namespaces.from: Same`, so routes in other namespaces than their Gateway are no longer attached unless the listener allows them.
5. **Check TLSRoutes against the stricter v1 schema:**
   - `hostnames` needs at least one entry, with no IP addresses;
   - exactly one rule;
   - `backendRefs` is required;
   - TLS listeners must set `tls.mode: Passthrough`.

   Update your manifests from `gateway.networking.k8s.io/v1alpha2` to `v1`, because `v1alpha2` is no longer served.
6. **Check `ServiceImport`s that use `target-group-arn`.** Since v2.3, it can't name a target group the controller manages (tagged `application-networking.k8s.aws/ManagedBy`). Use a `backendRef` with a ReferenceGrant, or a ServiceExport and ServiceImport, instead. External target groups are unaffected.

**During the deploy:**

- The CRDs are upgraded before the controller.
  - `GatewayApiCrdsAddOn` adopts the `TLSRoute` CRD that the v1.x controller chart installed, instead of failing because it already exists. The CRD is retained, so a rollback of the deployment doesn't delete it or your TLSRoutes.
  - The old v1.1.4 controller may crash-loop briefly until the v2.3.0 controller replaces it.
- Existing TLSRoutes stored as `v1alpha2` keep working. The API server converts them on read, and the controller re-stores them as `v1`.

**After the deploy:**

- Apply the updated controller CRDs. Helm doesn't upgrade CRDs on `helm upgrade`, and v2.3.0 changes the `VpcAssociationPolicy` CRD (private DNS options). It also adds the optional `ServiceNetwork` CRD (v2.1+); without it, the controller just skips the ServiceNetwork controller.
  ```bash
  for crd in accesslogpolicies iamauthpolicies serviceexports serviceimports servicenetworks targetgrouppolicies vpcassociationpolicies; do
    kubectl apply --server-side -f https://raw.githubusercontent.com/aws/aws-application-networking-k8s/v2.3.0/helm/crds/application-networking.k8s.aws_${crd}.yaml
  done
  ```
- Optional: once every TLSRoute has been reconciled, drop `v1alpha2` from the CRD's stored versions:
  ```bash
  kubectl patch crd tlsroutes.gateway.networking.k8s.io --subresource=status --type=merge \
    -p '{"status":{"storedVersions":["v1"]}}'
  ```

**Rolling back:** rolling the Gateway API CRDs back to v1.3.0 isn't supported, so test this upgrade on a non-production cluster first.

- Once v1.6.1 is applied, `v1` is the storage version for TLSRoute, TCPRoute, UDPRoute and BackendTLSPolicy, and it's recorded in their `status.storedVersions`. The v1.3.0 CRDs don't define `v1` for these, and the API server rejects a CRD update that drops a stored version.
- The `safe-upgrades.gateway.networking.k8s.io` ValidatingAdmissionPolicy also blocks installing CRDs older than v1.5, and installing experimental-channel CRDs over standard ones.
- Rolling back only the controller to v1.1.4 isn't supported either: it needs TLSRoute `v1alpha2`, which only the experimental channel serves, and the policy blocks switching to it.

If the v2.3.0 controller misbehaves, keep the v1.6.1 CRDs and fix forward, or restore the cluster from backup.

**Other changes in this release of the add-on:**

- The add-on passes the cluster name, VPC ID, region and account ID to the chart. Earlier versions left them empty, and the controller crash-looped with `vpcId is not specified` on nodes where pods can't reach instance metadata (IMDSv2 hop limit 1, the blueprints default).
- `logLevel` now takes effect. The chart reads `log.level`, and the add-on previously set a top-level `logLevel` that the chart ignored.
- The `amazon-vpc-lattice` GatewayClass is created at `gateway.networking.k8s.io/v1` instead of `v1beta1`.
- The IAM policy adds `tag:TagResources`, `tag:UntagResources` and `acm:ListCertificates`, matching upstream's recommended policy.

