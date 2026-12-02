# Neuron Addon

[AWS Neuron](https://awsdocs-neuron.readthedocs-hosted.com/en/latest/) is the SDK used to run deep learning workloads on AWS Inferentia and AWS Trainium based instances. This addon installs the official [Neuron Helm chart](https://github.com/aws-neuron/neuron-helm-charts) (`oci://public.ecr.aws/neuron/neuron-helm-chart`) on Amazon EKS. You **must** use Inferentia or Trainium instances (for example *inf2*, *trn1*, *trn2*).

The chart exposes Neuron devices in one of two mutually exclusive modes:

- **Device plugin** (default): advertises `aws.amazon.com/neuron` and `aws.amazon.com/neuroncore` extended resources.
- **DRA**: the Neuron Dynamic Resource Allocation driver advertises `resource.k8s.io` devices (DeviceClass `neuron.aws.com`). It supports topology-aware and connected-subset allocation and per-workload Logical NeuronCore (LNC) configuration.

`NeuronAddOn` is the current class name. `NeuronDevicePluginAddOn` is a deprecated alias for it.

## Usage

#### **`index.ts`**
```typescript
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { KubernetesVersion } from 'aws-cdk-lib/aws-eks';
import * as blueprints from '@aws-quickstart/eks-blueprints';

const app = new cdk.App();

const addOn = new blueprints.addons.NeuronAddOn();

const clusterProvider = new blueprints.GenericClusterProvider({
  version: KubernetesVersion.V1_34,
  managedNodeGroups: [
    inferentiaNodeGroup()
  ]
});

function inferentiaNodeGroup(): blueprints.ManagedNodeGroup {
  return {
    id: "mng1",
      instanceTypes: [new ec2.InstanceType('inf2.xlarge')],
      desiredSize: 1,
      maxSize: 2,
      nodeGroupSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
  };
}

const blueprint = blueprints.EksBlueprint.builder()
  .clusterProvider(clusterProvider)
  .addOns(addOn)
  .build(app, 'my-stack-name');
```

Once deployed, the device plugin DaemonSet is in the `kube-system` namespace.

```sh
$ kubectl get daemonset neuron-device-plugin -n kube-system

NAME                   DESIRED   CURRENT   READY   UP-TO-DATE   AVAILABLE   NODE SELECTOR   AGE
neuron-device-plugin   1         1         1       1            1           <none>          60s
```

## Configuration Options

- `deviceManagement`: `NeuronDeviceManagement.DEVICE_PLUGIN` (default) or `NeuronDeviceManagement.DRA`. DRA mode sets `draDriver.enabled=true` and `devicePlugin.enabled=false`.
- `enableNodeProblemDetector`: (boolean, default `false`) Sets `npd.enabled`.
- `validationMode`: (`DraValidationMode`, default `ERROR`) How DRA guardrail violations are reported.
- `values`: Arbitrary values to pass to the chart. See the chart [README](https://github.com/aws-neuron/neuron-helm-charts/blob/main/charts/neuron-helm-chart/README.md).

## Dynamic Resource Allocation (DRA)

```typescript
const addOn = new blueprints.addons.NeuronAddOn({
  deviceManagement: blueprints.addons.NeuronDeviceManagement.DRA,
});
```

The DRA driver runs as the `neuron-dra-driver-kubelet-plugin` DaemonSet in the `neuron-dra-driver` namespace and creates the `neuron.aws.com` DeviceClass. Keep the following in mind:

- **Kubernetes version.** The control plane needs Kubernetes 1.34 or later. Node AMIs must be 1.34.2 or later, because 1.34.0 and 1.34.1 have a DRA regression.
- **EKS Auto Mode.** The Neuron DRA driver isn't supported on Auto Mode, and the addon rejects that combination. Auto Mode's built-in DRA covers NVIDIA GPUs and EFA only. Use the Neuron device plugin on Auto Mode.
- **Karpenter.** Karpenter 1.15 dynamic DRA provisioning covers NVIDIA GPUs and EFA only. Neuron DRA workloads need static capacity: static Karpenter NodePools, managed node groups, or self-managed nodes. The addon logs a warning when Karpenter is in the blueprint.
- **No mixing.** Don't run the device plugin and the DRA driver on the same node. Doing so can silently oversubscribe devices.

See [Manage Neuron devices on Amazon EKS](https://docs.aws.amazon.com/eks/latest/userguide/device-management-neuron.html) and the [Neuron DRA documentation](https://awsdocs-neuron.readthedocs-hosted.com/en/latest/deploy/eks/dra.html).

## Functionality

1. Deploys the Neuron Helm chart (default `1.11.2`) as release `neuron-helm-chart` in `kube-system`.
2. Installs either the Neuron device plugin or the Neuron DRA driver, so blueprint workloads can use Inferentia or Trainium instances with the Neuron SDK.
