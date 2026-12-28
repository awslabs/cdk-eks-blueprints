# Karpenter Add-on

Karpenter add-on is based on the [Karpenter](https://github.com/kubernetes-sigs/karpenter) open source node provisioning project. For this add-on, it will utilize the [AWS provider](https://github.com/aws/karpenter-provider-aws), to ensure a more efficient and cost-effective way to manage workloads by launching just the right compute resources to handle a cluster's application on your EKS cluster.

At present the blueprints framework provides two versions of Karpenter add-on:

1. KarpenterV1AddOn. Stable version based on  `v1` version of CRDs that are expected to be backwards compatible moving forward. Use this version for new clusters moving forward. 
2. KarpenterAddOn. This version supports both `alpha` and `beta` versions of CRDs and is provided for legacy support and migration purposes. This add-on is deprecated and will not be getting new features. 

Karpenter works by:

* Watching for pods that the Kubernetes scheduler has marked as unschedulable,
* Evaluating scheduling constraints (resource requests, nodeselectors, affinities, tolerations, and topology spread constraints) requested by the pods,
* Provisioning nodes that meet the requirements of the pods,
* Scheduling the pods to run on the new nodes, and
* Removing the nodes when the nodes are no longer needed

## Prerequisites

1. There is no support for utilizing both Cluster Autoscaler **and** Karpenter. Therefore, any addons list that has both will result in an error `Deploying <name of your stack> failed due to conflicting add-on: ClusterAutoscalerAddOn.`.

2. (If using Spot), EC2 Spot Service Linked Role should be created. See [here](https://docs.aws.amazon.com/batch/latest/userguide/spot_fleet_IAM_role.html) for more details.

3. [Amazon EKS cluster with supported Kubernetes version](https://docs.aws.amazon.com/eks/latest/userguide/kubernetes-versions.html). Karpenter provides minimum supported Karpenter versions for each Kubernetes version in form of a matrix [here](https://karpenter.sh/docs/upgrading/compatibility/#compatibility-matrix).

## Usage

Blueprints release 1.17.x and above introduced a new Karpenter stable add-on based on `v1` version of CRDs. 
This addon simplifies Karpenter usage and is expected to provide backwards compatibility moving forward. 

```typescript

import * as blueprints from '@aws-quickstart/eks-blueprints';

const nodeClassSpec: blueprints.Ec2NodeClassV1Spec; = {
  amiFamily: "Bottlerocket", // AL2 is another popular option
  amiSelectorTerms: [
    { alias: "bottlerocket@v1.34.0" }, // alias allows to specify ami family and version. @latest also supported
  ],
  subnetSelectorTerms: [
    { tags: { Name: `${blueprintID}/${blueprintID}-vpc/PrivateSubnet*` } },
  ],
  securityGroupSelectorTerms: [
    { tags: { "aws:eks:cluster-name": `${blueprintID}` } },
  ],
};

const nodePoolSpec: blueprints.NodePoolV1Spec = {
  labels: {type: "karpenter-test"},
  annotations: {"eks-blueprints/owner": "young"},
  //taints: [{key: "workload", value: "test", effect: "NoSchedule"}],
  requirements: [
    {key: "node.kubernetes.io/instance-type", operator: "In", values: ["m5.2xlarge"]},
    {
      key: "topology.kubernetes.io/zone",
      operator: "In",
      values: [`${props?.env?.region}a`, `${props?.env?.region}b`],
    },
    {key: "kubernetes.io/arch", operator: "In", values: ["amd64", "arm64"]},
    {key: "karpenter.sh/capacity-type", operator: "In", values: ["spot"]},
  ],
  expireAfter: "20m",
  disruption: {consolidationPolicy: "WhenEmpty", consolidateAfter: "30s"},
};

const karpenterAddOn =  new addons.KarpenterV1AddOn({
    nodePoolSpec,
    ec2NodeClassSpec: nodeClassSpec,
    interruptionHandling: true
  });
```


## Usage Pre-Stable Releases (KarpenterAddOn legacy)

```typescript
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import * as blueprints from '@aws-quickstart/eks-blueprints';
import { EbsDeviceVolumeType } from 'aws-cdk-lib/aws-ec2';
import { KubernetesVersion } from 'aws-cdk-lib/aws-eks';

const app = new cdk.App();
const blueprintID = "my-stack-name"
const region = "us-west-2"

const karpenterAddOn = new blueprints.addons.KarpenterAddOn({
    version: 'v0.33.1',
    nodePoolSpec: {
      labels: {
          type: "karpenter-test"
      },
      annotations: {
          "eks-blueprints/owner": "platform-team"
      },
      requirements: [
          { key: 'node.kubernetes.io/instance-type', operator: 'In', values: ['m5.large'] },
          { key: 'topology.kubernetes.io/zone', operator: 'In', values: [`${region}a`, `${region}b`, `${region}c`] },
          { key: 'kubernetes.io/arch', operator: 'In', values: ['amd64','arm64']},
          { key: 'karpenter.sh/capacity-type', operator: 'In', values: ['on-demand']}, // spot is also supported for cost savings, please see #2 above
      ],
      disruption: {
          consolidationPolicy: "WhenEmpty",
          consolidateAfter: "30s",
          expireAfter: "20m",
          // budgets: [{nodes: "10%"}] // budgets are supported in versions 0.34+
      }
    },
    ec2NodeClassSpec: {
      amiFamily: "AL2",
      subnetSelectorTerms: [{ tags: { "Name": `${blueprintID}/${blueprintID}-vpc/PrivateSubnet*` } }],
      securityGroupSelectorTerms: [{ tags: { "aws:eks:cluster-name": `${blueprintID}` } }],
    },
    interruptionHandling: true,
    podIdentity: false, // Recommended true if using version 0.35+; otherwise, set false (as default) to use IRSA.
});

const blueprint = blueprints.EksBlueprint.builder()
  .version(KubernetesVersion.V1_28)
  .addOns(karpenterAddOn)
  .build(app, blueprintID);
```

The add-on automatically sets Helm Chart [values](https://github.com/aws/karpenter-provider-aws/tree/main/charts/karpenter#values), and it is **recommended** not to pass custom values for the following:
- settings.clusterName
- settings.interruptionQueue (if interruption handling is enabled)
- serviceAccount.create
- serviceAccount.name
- serviceAccount.annotations.eks.amazonaws.com/role-arn

To validate that Karpenter add-on is running ensure that the add-on deployments for the controller and the webhook are in `RUNNING` state:

```bash
# Assuming add-on is installed in the karpenter namespace.
$ kubectl get po -n karpenter
NAME                                          READY   STATUS    RESTARTS   AGE
blueprints-addon-karpenter-54fd978b89-hclmp   2/2     Running   0          99m
```

## Functionality

1. Creates Karpenter Node Role, Karpenter Instance Profile, and Karpenter Controller Policy (Please see Karpenter documentation [here](https://karpenter.sh/docs/getting-started/) for more details on what is required and why).
2. Creates `karpenter` namespace.
3. Creates Kubernetes Service Account, and manage credentials for karpenter with one of the following methods
   1. Associate AWS IAM Role with Karpenter Controller Policy attached using [IRSA](https://docs.aws.amazon.com/emr/latest/EMR-on-EKS-DevelopmentGuide/setting-up-enable-IAM.html).
   2. Use EKS Pod Identities by creating EKS Pod Identity association maps to the IAM role with the Karpenter Controller Policy attached to a service account in the Karpenter namespace.
4. Deploys Karpenter helm chart in the `karpenter` namespace, configuring the cluster name, endpoint, Instance Profile, and others necessary for functional addon.
5. If the user provides `nodePoolSpec` (and `ec2NodeClassSpec`), the addon will provisions a default Karpenter NodePool and EC2NodeClass CRDs. `nodePoolSpec` requires [requirements](https://karpenter.sh/docs/concepts/nodepools/#spectemplatespecrequirements) while `ec2NodeClassSpec` requires subnets and security groups. Based on what version of Karpenter you provide, you will need either `subnetSelector` and `securityGroupSelector` (for versions v0.31.x or down), or `subnetSelectorTerms` and `securityGroupSelectorTerms` (for versions v0.32.x and up).
6. As mentioned above, the CRDs installed will be different from v0.32.0, since Karpenter as a project graduated to beta in October 2023. This meant significant API changes, going from alpha to beta. The addon has reflected those changes and will deploy NodePool and EC2NodeClass for v1beta1 CRDs, versus Provisioner and AWSNodeTemplate for v1alpha5. You can read more about the changes in this [blog](https://aws.amazon.com/blogs/containers/karpenter-graduates-to-beta/). This addon can install the new CRDs by setting the `installCRDs` add-on option to true.

***NOTE: EKS Blueprints npm v1.14 and above introduces breaking changes to the addon. Please see [Upgrade Path](#upgrade-path) for more details.***

## Using Karpenter

To use Karpenter, you need to provision a Karpenter [NodePool](https://karpenter.sh/docs/concepts/nodepools/) and [EC2NodeClass](https://karpenter.sh/docs/concepts/nodeclasses/). NodePool sets constraints on the nodes that can be created by Karpenter and the pods that can run on those nodes. EC2NodeClass, once associated with a NodePool, will then provision those nodes (in the form of EC2 instances) based on the AWS specific settings. Multiple NodePools may point to the same EC2NodeClass.

This can be done in 2 ways:

1. Provide the properties as show in [Usage](#usage). If the NodePoolSpec is not provided, the addon will not deploy a NodePool or EC2NodeClass.

2. Use `kubectl` to apply a sample NodePool and EC2NodeClass:
```bash
cat <<EOF | kubectl apply -f -
apiVersion: karpenter.sh/v1beta1
kind: NodePool
metadata:
  name: default
spec:
  template:
    spec:
      nodeClassRef:
        name: default
---
apiVersion: karpenter.k8s.aws/v1beta1
kind: EC2NodeClass
metadata:
  name: default
spec:
  amiFamily: AL2
  subnetSelectorTerms:
    - tags:
        karpenter.sh/discovery: "${CLUSTER_NAME}"

  securityGroupSelectorTerms:
    # Select on any security group that has both the "karpenter.sh/discovery: ${CLUSTER_NAME}" tag
    # AND the "environment: test" tag OR any security group with the "my-security-group" name
    # OR any security group with ID "sg-063d7acfb4b06c82c"
    - tags:
        karpenter.sh/discovery: "${CLUSTER_NAME}"

  role: "KarpenterNodeRole-${CLUSTER_NAME}"

  userData: |
    echo "Hello world"

  tags:
    team: team-a
    app: team-a-app

  metadataOptions:
    httpEndpoint: enabled
    httpProtocolIPv6: disabled
    httpPutResponseHopLimit: 2
    httpTokens: required

  blockDeviceMappings:
    - deviceName: /dev/xvda
      ebs:
        volumeSize: 100Gi
        volumeType: gp3
        iops: 10000
        encrypted: true
        kmsKeyID: "1234abcd-12ab-34cd-56ef-1234567890ab"
        deleteOnTermination: true
        throughput: 125
        snapshotID: snap-0123456789

  detailedMonitoring: true

EOF
```

If you choose to create NodePool and EC2NodeClass manually, you **MUST** provide the tags that match the subnet and the security group from the Blueprints EKS cluster that you plan to use.

## Dynamic Resource Allocation (DRA) provisioning

Starting with Karpenter **v1.15** (the `KarpenterV1AddOn` default is `1.15.3`), Karpenter can **dynamically provision** (scale from zero) nodes for pods that request devices through DRA `ResourceClaim`s. This feature is **Alpha and off by default**. Without it, Karpenter only binds DRA pods to existing (static) capacity.

Enable it per driver with the typed `dra` option. The add-on sets the chart's AWS feature gates (`settings.awsFeatureGates.draNVIDIAGPU` / `draEFA`), and Karpenter then sets `IGNORE_DRA_REQUESTS=false` itself:

```typescript
const karpenterAddOn = new blueprints.addons.KarpenterV1AddOn({
  nodePoolSpec,               // no DRA-specific NodePool / EC2NodeClass fields are needed
  ec2NodeClassSpec: nodeClassSpec,
  dra: {
    nvidiaGpu: true,          // needs the NVIDIA DRA driver (gpu.nvidia.com) on the DRA nodes
    efa: true,                // needs the EFA DRA driver (DRANET, dra.net) on the DRA nodes
    // nvidiaConsumableCapacity: 4, // GPU time-slicing (K8s 1.36+): annotates the default EC2NodeClass
  },
});
```

Requirements and limitations:

- Karpenter **>= 1.15.0** and Kubernetes **>= 1.34**. Both are enforced at synth time.
- Only **whole NVIDIA GPUs** (`gpu.nvidia.com`) and **EFA** (`efa.networking.k8s.aws` DeviceClass) are supported.
- **Neuron, MIG (`mig.nvidia.com`), ComputeDomains (`compute-domain.nvidia.com`) and custom drivers** still need static capacity.
- Karpenter uses built-in, per-instance-type device metadata, so a new instance family needs a new Karpenter release.
- `nvidiaConsumableCapacity` (GPU time-slicing):
  - Requires `nvidiaGpu` and Kubernetes **1.36+**.
  - Requires `nodePoolSpec`/`ec2NodeClassSpec`, because it sets the `karpenter.k8s.aws/nvidia-consumable-capacity` annotation on the default EC2NodeClass.
  - Must match the NVIDIA driver's `consumableShares` setting.
  - Must be `"disabled"`, `"memory"`, `"unlimited"`, or a whole number of 1 or more; anything else fails synth, because Karpenter would mark the EC2NodeClass not ready.
- Raw Helm values `settings.enableDRA` (which turns on every AWS DRA gate) or `settings.awsFeatureGates.*` are also honored. However, `settings.enableDRA` cannot be combined with `dra.nvidiaGpu`/`dra.efa`, because the chart refuses to render that combination.
- The DRA driver for each gate you enable must run on the nodes Karpenter launches. Otherwise Karpenter launches nodes that can never serve the claim. The add-on warns when no matching driver add-on is in the blueprint (it matches add-ons by id, so a driver add-on with a custom id, or a driver installed outside the blueprint, still triggers the warning).
- Keep DRA and device-plugin NodePools apart with labels/nodeSelectors, because the DRA metadata applies to every NodePool that allows those instance types.
- The NVIDIA kubelet plugin needs the `nvidia.com/gpu.present=true` node label. The AL2023 NVIDIA AMI sets it; with other AMIs, add it to the NodePool labels.
- For EFA, leave the EC2NodeClass `networkInterfaces` unset. If EFA runs on GPU nodes, give DRANET a toleration for the `nvidia.com/gpu` taint.
- If you upgrade the Karpenter release by hand, `helm upgrade --reuse-values` fails because older charts default `ignoreDRARequests` to `true`. Blueprints deploys aren't affected: the CDK Helm handler always passes the full values.

See [Karpenter DRA](https://karpenter.sh/docs/tasks/dra/) and [EKS device management](https://docs.aws.amazon.com/eks/latest/userguide/device-management.html).

## Testing with a sample deployment

Now that the provisioner is deployed, Karpenter is active and ready to provision nodes. Create some pods using a deployment:

```bash
cat <<EOF | kubectl apply -f -
apiVersion: apps/v1
kind: Deployment
metadata:
  name: inflate
spec:
  replicas: 0
  selector:
    matchLabels:
      app: inflate
  template:
    metadata:
      labels:
        app: inflate
    spec:
      terminationGracePeriodSeconds: 0
      containers:
        - name: inflate
          image: public.ecr.aws/eks-distro/kubernetes/pause:3.2
          resources:
            requests:
              cpu: 1
EOF
```

Now scale the deployment:

```bash
kubectl scale deployment inflate --replicas 10
```

The provisioner will then start deploying more nodes to deploy the scaled replicas. You can verify by either looking at the karpenter controller logs,

```bash
kubectl logs -f -n karpenter $(kubectl get pods -n karpenter -l karpenter=controller -o name)
```

or, by looking at the nodes being created:

```bash
kubectl get nodes
```

## Troubleshooting

The following are common troubleshooting issues observed when implementing Karpenter:

1. For Karpenter version older than `0.14.0` deployed on Fargate Profiles, `values.yaml` must be overridden, setting `dnsPolicy` to `Default`. Versions after `0.14.0` has `dnsPolicy` value set default to `Default`. This is to ensure CoreDNS is set correctly on Fargate nodes.

2. With the upgrade to the new OCI registry starting with `v0.17.0`, if you try to upgrade you may get a following error:

```
Received response status [FAILED] from custom resource. Message returned: Error: b'Error: path "/tmp/tmpkxgr57q5/blueprints-addon-karpenter" not found\n'
```

Karpenter, starting from the OCI registry versions, will untar the files under `karpenter` release name only. So if you have previous version deployed under a different release name, you will run into the above error. Therefore, in order to upgrade, you will have to take the following steps:

  1. Remove the existing add-on.
  2. Re-deploy the Karpenter add-on with the release name `karpenter`.

## Upgrade Path

> **Upgrading the default from 1.13.0 to 1.15.3:** read the upstream [1.14](https://karpenter.sh/docs/upgrading/upgrade-guide/#upgrading-to-1140) and [1.15](https://karpenter.sh/docs/upgrading/upgrade-guide/#upgrading-to-1150) upgrade notes before deploying. In particular, for your own NodePools and EC2NodeClasses:
>
> - **v1.15.3, Action Required:** EC2NodeClass selector terms whose `tags`, `name` or `ssmParameter` is empty are now ignored instead of matching. Check `subnetSelectorTerms`, `securityGroupSelectorTerms` and `amiSelectorTerms` for empty values: a term left with nothing to match can make the NodeClass select no subnets, security groups or AMIs. See the [v1.15.3 release notes](https://github.com/aws/karpenter-provider-aws/releases/tag/v1.15.3).
> - **v1.15.0:** with the `NodeRepair` feature gate on, Node Auto Repair now honors disruption budgets, so a `nodes: "0"` budget stops repair.
> - **v1.15.0:** `spec.kubelet` validation moved to the controller. `podsPerCore` on Bottlerocket, or more than one `clusterDNS`, now leaves the EC2NodeClass NotReady.
> - **CRDs:** 1.14 adds the `capacitybuffers` CRD, and 1.15 adds `Unhealthy` to the disruption budget `reasons`. With the default `installCRDs: true` the add-on upgrades the `karpenter-crd` chart to the same version. With `installCRDs: false`, upgrade the CRDs yourself first.
> - **IAM:** the controller policy adds `ec2:RebootInstances` (scoped like `ec2:TerminateInstances`), which 1.15's `RebootForRepair` uses.

The addon introduces breaking changes for Blueprints npm version v0.14 and later. Here are the details:

- EKS Blueprints will only support minimum Karpenter version that matches the supporter EKS Kubernetes version. Please see the compatibility matrix [here](https://karpenter.sh/docs/upgrading/compatibility/). If you provide incompatible version (i.e. providing version 0.27.x for EKS version 1.27), you will see warnings in the logs but will proceed deployment. You will run into compatibility issues.
- The add-on will no longer support any versions below v0.21.0
- User provided properties have been refactored to better reflect the parameters of the various Karpenter resources (i.e. NodePool, EC2NodeClass)
- For NodePool and EC2NodeClass, the parameters will apply to either the v1alpha5 CRDs ( provisioner, AWSNodeTemplate, for Karpenter versions v0.31.x or earlier) or v1beta1 CRDs (NodePool, EC2NodeClass, for Karpenter versions v0.32.x and later). **If you provide non-matching parameters, i.e. providing `consolidation` instead of `disruption` for Karpenter version v0.33.1, you will see an error with stack failing to provision.** Please consult the [upgrade guide](https://karpenter.sh/docs/upgrading/upgrade-guide/) to see the changes for various versions.
- To have the add-on install new CRDs after an initial install, set the `installCRDs` option to true.

### CRD Lifecycle Management (KarpenterV1AddOn)

Helm only processes CRDs in the `crds/` directory during `helm install`, never during `helm upgrade`. This means that when you upgrade Karpenter versions via CDK, the controller runs the new version but the CRDs remain stale — causing silent failures where new CRD features (e.g., `Gte`/`Lte` operators added in v1.9.0) are unavailable.

To solve this, `KarpenterV1AddOn` deploys the official [`karpenter-crd`](https://gallery.ecr.aws/karpenter/karpenter-crd) Helm chart before the main Karpenter chart. This CRD chart places CRDs in `templates/` instead of `crds/`, ensuring they are updated on every `helm upgrade`.

**This is enabled by default.** The CRD chart version is automatically kept in sync with the main Karpenter chart version.

To opt out (not recommended):

```typescript
new blueprints.KarpenterV1AddOn({
    installCRDs: false,
});
```

If you are upgrading from earlier version of Blueprints and need to add the Karpenter addon, please ensure the following:

1. You are using the minimum Karpenter version supported by the Kubernetes version of your blueprint cluster. Not doing so will cause incompatibility issues.

2. Starting v0.32.0, Karpenter introduces the new beta APIs (v1beta1), and therefore the addon will make v1alpha5 CRDs obsolete. Ensure that you are providing the corresponding, matching parameters.
