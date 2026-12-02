# GPU Builder

The `GpuBuilder` prepares an EKS cluster for accelerated workloads. It creates:

- an EKS cluster with the Kubernetes version and cluster tags you pass;
- a managed node group of accelerated instances, using the AL2023 NVIDIA AMI on Kubernetes 1.33+, the AL2023 Neuron AMI for Inferentia/Trainium, and IMDSv2 only;
- the device stack you enable with the methods below.

## Input Parameters

`GpuOptions` supports the following parameters:

- `kubernetesVersion`: required. The Kubernetes version for the cluster.
- `instanceClass` / `instanceSize`: required. The accelerated instance type, for example `G6` / `XLARGE2`, `P5` / `XLARGE48`, or `INF2` / `XLARGE` for Neuron.
- `gpuAmiType`: optional. The node group AMI type.
  - Default: `AL2023_X86_64_NVIDIA` on 1.33+, `AL2023_X86_64_NEURON` for `inf*`/`trn*` instance classes, and `AL2_X86_64_GPU` below 1.33. EKS doesn't publish AL2 AMIs from 1.33.
  - `BOTTLEROCKET_X86_64_NVIDIA` is also supported. Bottlerocket's NVIDIA AMI ships its own device plugin, so disable it when you use DRA.
- `desiredNodeSize`, `minNodeSize`, `maxNodeSize`: optional. The node group size (default 2, 2 and 3).
- `blockDeviceSize`: optional, default 50 GiB. The size of the AL2023 root volume, the Bottlerocket data volume, or the AL2 `/dev/sda1` volume.
- `clusterProviderTags`, `nodeGroupTags`: optional. Tags for the cluster and the node group.

## Device stacks

| Method | Installs | Notes |
|---|---|---|
| `enableGpu(values?)` | NVIDIA GPU Operator, device plugin (`nvidia.com/gpu`) | Pass GPU Operator Helm values. |
| `enableGpuDra(props?)` | NVIDIA GPU Operator in DRA mode | Kubernetes 1.34+. Workloads use ResourceClaims. Use instead of `enableGpu`. |
| `enableNeuron(props?)` | AWS Neuron stack (device plugin, or DRA with `deviceManagement: NeuronDeviceManagement.DRA`) | Use a Neuron `instanceClass`. Neuron DRA needs 1.34+ and static capacity. |
| `enableEfaDra(props?)` | EFA DRA driver (DRANET) | Kubernetes 1.34+, on EFA-capable instances (e.g. P5, P6, Trn2). |
| `withKarpenter(options?)` | Karpenter with a NodePool for the accelerated instance families | Added at `build()`. See below. |

Each method also adds the cluster networking addons (AWS Load Balancer Controller, cert-manager, CoreDNS, kube-proxy, VPC CNI) once.

### Dynamic capacity with Karpenter

`withKarpenter()` adds `KarpenterV1AddOn`. The static node group still runs, and Karpenter adds capacity on demand. It configures:

- a NodePool limited to your `instanceClass` family, or `instanceFamilies`, with on-demand capacity by default (`capacityTypes`);
- an AL2023 EC2NodeClass (`al2023@latest`, which resolves to the NVIDIA or Neuron variant), whose subnets and security groups are selected by the blueprint's own tags;
- Karpenter's DRA dynamic provisioning (Alpha, Karpenter 1.15+), turned on automatically for the NVIDIA or EFA DRA drivers you enable. Neuron DRA still uses static capacity only.

Pass `addOnProps` to override any of the generated `KarpenterV1AddOn` settings.

### Using the GPU node group from another builder

`GpuBuilder.gpuClusterProvider(options)` returns this builder's cluster provider, so other builders can use the same GPU nodes:

```typescript
blueprints.EksBlueprint.builder()
  .clusterProvider(blueprints.GpuBuilder.gpuClusterProvider(options))
  .addOns(new blueprints.addons.GpuOperatorAddon())
  .build(scope, "gpu-cluster");
```

### Demonstration - Running GPUs on EKS Cluster

The below usage helps you with a demonstration to use `GpuBuilder` to configure a required setup as you prepare a blueprint for setting up GPU nodes on a new EKS cluster.

```typescript
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as eks from "aws-cdk-lib/aws-eks";
import { Construct } from "constructs";
import { GpuBuilder, GpuOptions } from "@aws-quickstart/eks-blueprints";

export default class GpuConstruct {
    build(scope: Construct, id: string) {
        const account = process.env.CDK_DEFAULT_ACCOUNT!;
        const region = process.env.CDK_DEFAULT_REGION!;
        const stackID = `${id}-eks-blueprint`;

        const options: GpuOptions = {
            kubernetesVersion: eks.KubernetesVersion.of("1.34"),
            instanceClass: ec2.InstanceClass.G5,
            instanceSize: ec2.InstanceSize.XLARGE
        };

        // GPU Operator Helm values. Leave component versions to the chart so they match
        // the operator release.
        const values = {
            mig: { strategy: "mixed" },
            migManager: { enabled: true },
        };

        GpuBuilder.builder(options)
            .account(account)
            .region(region)
            .enableGpu(values)
            .build(scope, stackID);
    }
}

```
