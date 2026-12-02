import * as cdk from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as eks from "aws-cdk-lib/aws-eks";
import { NodegroupAmiType } from "aws-cdk-lib/aws-eks";
import { Construct } from "constructs";
import * as semver from "semver";
import { merge } from "ts-deepmerge";
import * as addons from "../addons";
import { ValuesSchema } from "../addons/gpu-operator/values";
import * as clusterproviders from "../cluster-providers";
import { ClusterAddOn } from "../spi";
import { BlueprintBuilder, EksBlueprint } from "../stacks";

/**
 * Configuration options for GPU Builder.
 */
export interface GpuOptions {
    /**
     * Required, Kubernetes version to use for the cluster.
     */
    kubernetesVersion: eks.KubernetesVersion,
    /**
     * Required, Instance class to use for the cluster, e.g. `G6`, `P5`, or a Neuron
     * family (`INF2`, `TRN1`) together with {@link GpuBuilder.enableNeuron}.
     */
    instanceClass: ec2.InstanceClass,
    /**
     * Required, Instance size to use for the cluster.
     */
    instanceSize: ec2.InstanceSize,
    /**
     * Optional, AMI type for the accelerated node group.
     * @default AL2023 NVIDIA (`AL2023_X86_64_NVIDIA`) on Kubernetes 1.33+, AL2023 Neuron for
     * Inferentia/Trainium instance classes, and AL2 GPU below 1.33 (EKS doesn't publish AL2
     * AMIs from 1.33).
     */
    gpuAmiType?: NodegroupAmiType,
    /**
     * Optional, Desired number of nodes to use for the cluster.
     */
    desiredNodeSize?: number,
    /**
     * Optional, Minimum number of nodes to use for the cluster.
     */
    minNodeSize?: number,
    /**
     * Optional, Maximum number of nodes to use for the cluster.
     */
    maxNodeSize?: number,
    /**
     * Optional, Block device size.
     */
    blockDeviceSize?: number,
    /**
     * Optional, Cluster Provider Tags.
     */
    clusterProviderTags?: {
        [key: string]: string;
    },

    /**
     * Optional, Node Group Tags for the accelerated nodes.
     */
    nodeGroupTags?: {
        [key: string]: string;
    }
}

/**
 * Options for dynamic accelerated capacity with Karpenter ({@link GpuBuilder.withKarpenter}).
 */
export interface GpuKarpenterOptions {
    /**
     * Instance families the GPU NodePool may launch.
     * @default the builder's `instanceClass`
     */
    instanceFamilies?: string[];
    /**
     * Capacity types the GPU NodePool may launch.
     * @default ["on-demand"]
     */
    capacityTypes?: ("on-demand" | "spot" | "reserved")[];
    /**
     * Extra `KarpenterV1AddOn` props, deep-merged over the generated NodePool, EC2NodeClass and
     * DRA settings.
     */
    addOnProps?: addons.KarpenterV1AddOnProps;
}

/**
 * Default props to be used when creating the GPU nodes
 * for EKS cluster
 */
const defaultOptions: GpuOptions = {
    kubernetesVersion: eks.KubernetesVersion.of("1.28"),
    instanceClass: ec2.InstanceClass.G5,
    instanceSize: ec2.InstanceSize.XLARGE,
    desiredNodeSize: 2,
    minNodeSize: 2,
    maxNodeSize: 3,
    blockDeviceSize: 50,
    clusterProviderTags: {
        "Name": "blueprints-gpu-eks-cluster",
        "Type": "generic-gpu-cluster"
    },
    nodeGroupTags: {
        "Name": "Mng-linux-Gpu",
        "Type": "Managed-linux-Gpu-Node-Group",
        "LaunchTemplate": "Linux-Launch-Template",
    }
};

const NEURON_CLASS_PREFIXES = ["inf", "trn"];
const MIN_DRA_K8S = "1.34.0";

/**
 * GpuBuilder prepares an EKS cluster for accelerated workloads: a managed node group of
 * accelerated instances, plus one of the device stacks below.
 *
 *  - {@link enableGpu}: NVIDIA GPU Operator with the classic device plugin (`nvidia.com/gpu`).
 *  - {@link enableGpuDra}: NVIDIA GPU Operator in DRA mode (`resource.k8s.io` devices, K8s 1.34+).
 *  - {@link enableNeuron}: AWS Neuron stack for Inferentia/Trainium (device plugin or DRA).
 *  - {@link enableEfaDra}: EFA DRA driver (DRANET), for EFA-capable instances.
 *  - {@link withKarpenter}: dynamic accelerated capacity with Karpenter, in addition to the
 *    static node group. It enables Karpenter's DRA provisioning for whichever NVIDIA/EFA DRA
 *    drivers are enabled.
 */
export class GpuBuilder extends BlueprintBuilder {

    private gpuOptions: GpuOptions;
    private baseAdded = false;
    private nvidiaDra = false;
    private efaDra = false;
    private karpenterOptions?: GpuKarpenterOptions;

    /**
     * NVIDIA GPU Operator with the device plugin. Pass GPU Operator Helm values to customize it.
     */
    public enableGpu(values?: ValuesSchema): GpuBuilder {
        return this.addOns(
            ...this.baseAddOns(),
            new addons.GpuOperatorAddon({ values })
        );
    }

    /**
     * NVIDIA GPU Operator in Dynamic Resource Allocation mode (GPUCluster CR + NVIDIA DRA
     * driver). Workloads request GPUs with ResourceClaims instead of `nvidia.com/gpu`.
     * Requires Kubernetes 1.34+. Use instead of {@link enableGpu}, not with it.
     */
    public enableGpuDra(props?: Omit<addons.GpuOperatorAddonProps, "enableDra">): GpuBuilder {
        this.requireDraVersion("enableGpuDra");
        this.nvidiaDra = true;
        return this.addOns(
            ...this.baseAddOns(),
            new addons.GpuOperatorAddon({ ...props, enableDra: true })
        );
    }

    /**
     * AWS Neuron stack for Inferentia/Trainium nodes. Pair with a Neuron `instanceClass`
     * (e.g. `INF2`, `TRN1`), which selects the AL2023 Neuron AMI by default.
     */
    public enableNeuron(props?: addons.NeuronAddOnProps): GpuBuilder {
        if (props?.deviceManagement === addons.NeuronDeviceManagement.DRA) {
            this.requireDraVersion("enableNeuron (DRA)");
        }
        return this.addOns(
            ...this.baseAddOns(),
            new addons.NeuronAddOn(props)
        );
    }

    /**
     * EFA DRA driver (DRANET) for EFA-capable instances (e.g. P5, P6, Trn2). Requires
     * Kubernetes 1.34+ and can't run next to the EFA device plugin.
     */
    public enableEfaDra(props?: addons.DranetAddOnProps): GpuBuilder {
        this.requireDraVersion("enableEfaDra");
        this.efaDra = true;
        return this.addOns(
            ...this.baseAddOns(),
            new addons.DranetAddOn(props)
        );
    }

    /**
     * Adds Karpenter with a NodePool for the accelerated instance families, so capacity
     * scales with demand on top of the static node group. If {@link enableGpuDra} or
     * {@link enableEfaDra} is used, Karpenter's DRA dynamic provisioning is turned on for
     * those drivers (Alpha, Karpenter 1.15+). Neuron DRA still needs static capacity.
     */
    public withKarpenter(options?: GpuKarpenterOptions): GpuBuilder {
        this.karpenterOptions = options ?? {};
        return this;
    }

    public build(scope: Construct, id: string, stackProps?: cdk.StackProps): EksBlueprint {
        if (this.karpenterOptions) {
            this.addOns(new addons.KarpenterV1AddOn(this.karpenterProps(id)));
        }
        return super.build(scope, id, stackProps);
    }

    /**
     * The cluster provider this builder uses: an EKS cluster with a managed node group of
     * accelerated instances. Use it to give another builder GPU nodes, e.g.
     * `AgenticBuilder.builder().clusterProvider(GpuBuilder.gpuClusterProvider(options))`.
     */
    public static gpuClusterProvider(options: GpuOptions): clusterproviders.GenericClusterProvider {
        const mergedOptions = merge(defaultOptions, options) as GpuOptions;
        return new clusterproviders.GenericClusterProvider({
            version: mergedOptions.kubernetesVersion,
            tags: mergedOptions.clusterProviderTags,
            managedNodeGroups: [
                addGpuNodeGroup(mergedOptions),
            ]
        });
    }

    /**
     * Creates a GPU builder with a managed node group of accelerated instances.
     */
    public static builder(options: GpuOptions): GpuBuilder {
        const builder = new GpuBuilder();
        builder.gpuOptions = merge(defaultOptions, options) as GpuOptions;
        builder
            .clusterProvider(GpuBuilder.gpuClusterProvider(options))
            .addOns(
                new addons.UsageTrackingAddOn({ tags: ["gpu-builder"] }),
            );
        return builder;
    }

    /** Cluster networking addons, added once whichever device stacks are enabled. */
    private baseAddOns(): ClusterAddOn[] {
        if (this.baseAdded) {
            return [];
        }
        this.baseAdded = true;
        return [
            new addons.AwsLoadBalancerControllerAddOn(),
            new addons.CertManagerAddOn(),
            new addons.CoreDnsAddOn(),
            new addons.KubeProxyAddOn(),
            new addons.VpcCniAddOn(),
        ];
    }

    private requireDraVersion(feature: string): void {
        const version = semver.coerce(this.gpuOptions.kubernetesVersion.version);
        if (version && semver.lt(version, MIN_DRA_K8S)) {
            throw new Error(`GpuBuilder: ${feature} requires Kubernetes ${MIN_DRA_K8S} or later, `
                + `but the builder uses ${this.gpuOptions.kubernetesVersion.version}.`);
        }
    }

    private karpenterProps(id: string): addons.KarpenterV1AddOnProps {
        const options = this.karpenterOptions!;
        const families = options.instanceFamilies ?? [this.gpuOptions.instanceClass.toString()];
        const generated: addons.KarpenterV1AddOnProps = {
            nodePoolSpec: {
                labels: { "blueprints.eks.aws/accelerated": "true" },
                requirements: [
                    { key: "karpenter.k8s.aws/instance-family", operator: "In", values: families },
                    { key: "karpenter.sh/capacity-type", operator: "In", values: options.capacityTypes ?? ["on-demand"] },
                    { key: "kubernetes.io/arch", operator: "In", values: ["amd64"] },
                ],
            },
            ec2NodeClassSpec: {
                // The AL2023 alias resolves to the NVIDIA or Neuron variant for accelerated instances.
                amiFamily: "AL2023",
                amiSelectorTerms: [{ alias: "al2023@latest" }],
                subnetSelectorTerms: [{ tags: { Name: `${id}/${id}-vpc/PrivateSubnet*` } }],
                securityGroupSelectorTerms: [{ tags: { "aws:eks:cluster-name": id } }],
            },
            ...(this.nvidiaDra || this.efaDra
                ? { dra: { ...(this.nvidiaDra ? { nvidiaGpu: true } : {}), ...(this.efaDra ? { efa: true } : {}) } }
                : {}),
        };
        return merge(generated, options.addOnProps ?? {}) as addons.KarpenterV1AddOnProps;
    }
}

/**
 * Picks the accelerated AMI type: explicit option, else Neuron for inf/trn classes, else
 * AL2023 NVIDIA on 1.33+ and AL2 GPU on older versions (kept so existing node groups
 * aren't replaced).
 */
function gpuAmiType(options: GpuOptions): NodegroupAmiType {
    if (options.gpuAmiType) {
        return options.gpuAmiType;
    }
    const instanceClass = options.instanceClass.toString().toLowerCase();
    if (NEURON_CLASS_PREFIXES.some(p => instanceClass.startsWith(p))) {
        return NodegroupAmiType.AL2023_X86_64_NEURON;
    }
    const version = semver.coerce(options.kubernetesVersion.version);
    return version && semver.gte(version, "1.33.0")
        ? NodegroupAmiType.AL2023_X86_64_NVIDIA
        : NodegroupAmiType.AL2_X86_64_GPU;
}

/**
 * This function adds a GPU node group to the cluster.
 * @param: options: GpuOptions
 * @returns: blueprints.ManagedNodeGroup
 */
function addGpuNodeGroup(options: GpuOptions): clusterproviders.ManagedNodeGroup {
    const amiType = gpuAmiType(options);
    return {
        id: "mng-linux-gpu-01",
        amiType,
        instanceTypes: [new ec2.InstanceType(`${options.instanceClass}.${options.instanceSize}`)],
        desiredSize: options.desiredNodeSize,
        minSize: options.minNodeSize,
        maxSize: options.maxNodeSize,
        nodeGroupSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
        launchTemplate: {
            tags: options.nodeGroupTags,
            // IMDSv2 only, with a hop limit of 2 so pods that still read instance metadata work.
            requireImdsv2: true,
            httpPutResponseHopLimit: 2,
            blockDevices: [
                {
                    deviceName: blockDeviceName(amiType),
                    volume: ec2.BlockDeviceVolume.ebs(options.blockDeviceSize!),
                }
            ]
        }
    };
}

/**
 * Device to size with `blockDeviceSize`: the AL2023 root volume (`/dev/xvda`), the
 * Bottlerocket data volume (`/dev/xvdb`, where images and pods live), and `/dev/sda1` for
 * AL2 as before (unchanged so existing node groups aren't replaced).
 */
function blockDeviceName(amiType: NodegroupAmiType): string {
    if (amiType === NodegroupAmiType.AL2_X86_64_GPU) {
        return "/dev/sda1";
    }
    return amiType.toString().startsWith("BOTTLEROCKET") ? "/dev/xvdb" : "/dev/xvda";
}
