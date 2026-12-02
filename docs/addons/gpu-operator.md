# NVIDIA GPU-Operator Add-on

Configuring and managing nodes with NVIDIA GPUs requires configuration of multiple software components such as drivers, container runtimes or other libraries which is difficult and error-prone.
The [gpu-operator](https://github.com/NVIDIA/gpu-operator) automates the management of all NVIDIA software components needed to provision GPU. These components include the NVIDIA drivers (to enable CUDA), Kubernetes device plugin for GPUs, the NVIDIA Container Runtime, automatic node labelling, DCGM based monitoring and others. The GPU Operator allows administrators of Kubernetes clusters to manage GPU nodes just like CPU nodes in the cluster. Instead of provisioning a special OS image for GPU nodes, administrators can rely on a standard OS image for both CPU and GPU nodes and then rely on the GPU Operator to provision the required software components for GPUs.

## Usage

```typescript
import * as cdk from 'aws-cdk-lib';
import * as blueprints from '@aws-quickstart/eks-blueprints';

const app = new cdk.App();

const addOn = new blueprints.addons.GpuOperatorAddon();

const blueprint = blueprints.EksBlueprint.builder()
  .version("auto")
  .addOns(addOn)
  .build(app, 'my-stack-name');
```

## Configuration Options

- `createNamespace`: (boolean) If you want CDK to create the namespace for you.

- `enableDra`: (boolean, default `false`) Deploy the Dynamic Resource Allocation (DRA) stack (the `GPUCluster` CR plus the bundled NVIDIA DRA driver) instead of the device-plugin `ClusterPolicy` stack. Sets `gpuCluster.deployCR=true` and `clusterPolicy.deployCR=false`; the two CRs are mutually exclusive.

- `enableComputeDomains`: (boolean, default `true`) With `enableDra`, enable ComputeDomains (Multi-Node NVLink) in the DRA driver.

- `draFeatureGates`: With `enableDra`, alpha DRA driver feature gates, for example `{ MPSSupport: true }`.

- `validationMode`: (`DraValidationMode`, default `ERROR`) How DRA guardrail violations are reported.

- `values`: Arbitrary values to pass to the chart. Refer to the GPU Operator [Chart Customization Options](https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/getting-started.html#chart-customization-options) for additional details. It also supports all [standard helm configuration options](https://github.com/aws-quickstart/cdk-eks-blueprints/blob/main/docs/addons/index.md#standard-helm-add-on-configuration-options).

## Dynamic Resource Allocation (DRA)

Amazon EKS recommends the NVIDIA DRA driver for new deployments on Kubernetes 1.34 and later. The device plugin remains fully supported. See [Use the NVIDIA DRA driver or device plugin on Amazon EKS](https://docs.aws.amazon.com/eks/latest/userguide/device-management-nvidia-dra-device-plugin.html).

```typescript
const addOn = new blueprints.addons.GpuOperatorAddon({ enableDra: true });
```

Keep the following in mind:

- **Kubernetes version.** The addon requires Kubernetes 1.34 or later. NVIDIA's `GPUCluster` workflow also needs node Kubernetes v1.34.2 or later, NVIDIA driver 580 or later, and a CDI-capable runtime. The EKS AL2023 NVIDIA and Bottlerocket NVIDIA AMIs ship the host driver and container toolkit.
- **EKS Auto Mode.** `enableDra` is rejected on Auto Mode. On Kubernetes 1.36 and later, Auto Mode includes the NVIDIA DRA driver in the node runtime, so you only create the `gpu.nvidia.com` DeviceClass yourself.
- **Bottlerocket.** The Bottlerocket NVIDIA variants enable a built-in device plugin, which can't run on the same node as the DRA driver. Set `settings.kubelet-device-plugins.nvidia.enabled = false` in the node user data. This setting needs Bottlerocket 1.63.0 or later.
- **Karpenter.** Pair the addon with `KarpenterV1AddOn({ dra: { nvidiaGpu: true } })` (Karpenter 1.15 or later, Alpha) to scale from zero for whole-GPU claims. MIG and ComputeDomain claims still need static capacity.
- **Operator-managed drivers.** NVIDIA lists a known issue in GPU Operator v26.7.3: the DRA driver needs Driver Manager v0.13.0, but the chart's defaults keep the previous version. With `enableDra`, the add-on sets `driver.manager.version: v0.13.0` unless you set `driver.manager.version` yourself or disable the operator-managed driver (`driver.enabled: false`). On an existing cluster, changing this image triggers a driver upgrade on each node and can evict GPU workloads.

## Version notes

The default chart is `v26.7.3`. It ships DCGM Exporter 4.9.0, which renames the default metrics to the DCGM 4.7 field names, and changes the units of eleven of them. For example, `DCGM_FI_DEV_GPU_UTIL` (percent) becomes `DCGM_FI_DEV_GPU_UTIL_RATIO` (0 to 1), and `DCGM_FI_DEV_FB_USED` (MiB) becomes `DCGM_FI_DEV_FB_USED_BYTES`. The driver-version label also changes, from `DCGM_FI_DRIVER_VERSION` to `DCGM_FI_SYSTEM_DRIVER_VERSION`. Write dashboards, alerts and queries against the new names; the full list is in the DCGM Exporter 4.9.0 release notes. See the [GPU Operator release notes](https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/release-notes.html).

## Validation

To validate that the GPU Operator is installed properly in the cluster, check if the namespace is created and pods are running.

Verify if the namespace is created correctly
```bash
kubectl get ns | grep "gpu-operator"
```
There should be list the gpu-operator namespace
```bash
gpu-operator         Active   8h
```
Verify if everything is running correctly in the gpu-operator namespace
```bash
kubectl get all -n gpu-operator  
```
This should list 3 services (gpu-operator, node feature discovery, and dcgm exporter), 2 deployments, and 2 replica sets.
For Eg:
```bash
NAME                                                                  READY   STATUS      RESTARTS   AGE
pod/gpu-feature-discovery-z46kh                                       1/1     Running     0          8h
pod/gpu-operator-5f9dfcb867-ccwm5                                     1/1     Running     0          8h
pod/nvidia-container-toolkit-daemonset-nrb2d                          1/1     Running     0          8h
pod/nvidia-cuda-validator-ln9mf                                       0/1     Completed   0          8h
pod/nvidia-dcgm-exporter-p9n2w                                        1/1     Running     0          8h
pod/nvidia-device-plugin-daemonset-lwbb7                              1/1     Running     0          8h
pod/nvidia-device-plugin-validator-rlh86                              0/1     Completed   0          8h
pod/nvidia-gpu-operator-node-feature-discovery-master-6fb7d9469w4hw   1/1     Running     0          8h
pod/nvidia-gpu-operator-node-feature-discovery-worker-82b48           1/1     Running     0          8h
pod/nvidia-operator-validator-5b7j2                                   1/1     Running     0          8h

NAME                                                        TYPE        CLUSTER-IP       EXTERNAL-IP   PORT(S)    AGE
service/gpu-operator                                        ClusterIP   172.20.181.207   <none>        8080/TCP   8h
service/nvidia-dcgm-exporter                                ClusterIP   172.20.81.118    <none>        9400/TCP   8h
service/nvidia-gpu-operator-node-feature-discovery-master   ClusterIP   172.20.198.97    <none>        8080/TCP   8h

NAME                                                               DESIRED   CURRENT   READY   UP-TO-DATE   AVAILABLE   NODE SELECTOR                                      AGE
daemonset.apps/gpu-feature-discovery                               1         1         1       1            1           nvidia.com/gpu.deploy.gpu-feature-discovery=true   8h
daemonset.apps/nvidia-container-toolkit-daemonset                  1         1         1       1            1           nvidia.com/gpu.deploy.container-toolkit=true       8h
daemonset.apps/nvidia-dcgm-exporter                                1         1         1       1            1           nvidia.com/gpu.deploy.dcgm-exporter=true           8h
daemonset.apps/nvidia-device-plugin-daemonset                      1         1         1       1            1           nvidia.com/gpu.deploy.device-plugin=true           8h
daemonset.apps/nvidia-driver-daemonset                             0         0         0       0            0           nvidia.com/gpu.deploy.driver=true                  8h
daemonset.apps/nvidia-gpu-operator-node-feature-discovery-worker   1         1         1       1            1           <none>                                             8h
daemonset.apps/nvidia-mig-manager                                  0         0         0       0            0           nvidia.com/gpu.deploy.mig-manager=true             8h
daemonset.apps/nvidia-operator-validator                           1         1         1       1            1           nvidia.com/gpu.deploy.operator-validator=true      8h

NAME                                                                READY   UP-TO-DATE   AVAILABLE   AGE
deployment.apps/gpu-operator                                        1/1     1            1           8h
deployment.apps/nvidia-gpu-operator-node-feature-discovery-master   1/1     1            1           8h

NAME                                                                           DESIRED   CURRENT   READY   AGE
replicaset.apps/gpu-operator-5f9dfcb867                                        1         1         1       8h
replicaset.apps/nvidia-gpu-operator-node-feature-discovery-master-6fb7d94695   1         1         1       8h
```

## Testing

