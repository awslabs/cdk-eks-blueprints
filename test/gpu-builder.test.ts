import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { KubernetesVersion, NodegroupAmiType } from 'aws-cdk-lib/aws-eks';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as blueprints from '../lib';
import { GpuBuilder } from '../lib';

const builder = (options: Partial<blueprints.GpuOptions> = {}) => GpuBuilder.builder({
    kubernetesVersion: KubernetesVersion.V1_34,
    instanceClass: ec2.InstanceClass.G6,
    instanceSize: ec2.InstanceSize.XLARGE2,
    ...options,
}).account("123456789012").region("us-west-2");

const charts = (template: Template) => Object.values(template.findResources("Custom::AWSCDK-EKS-HelmChart"))
    .map((r: any) => r.Properties.Chart);

describe('GpuBuilder', () => {

    test("uses the AL2023 NVIDIA AMI on 1.33+ and requires IMDSv2", async () => {
        const template = Template.fromStack(await builder().enableGpu().buildAsync(new cdk.App(), 'gpu-al2023'));

        template.hasResourceProperties("AWS::EKS::Nodegroup", {
            AmiType: "AL2023_x86_64_NVIDIA",
            InstanceTypes: ["g6.2xlarge"],
        });
        template.hasResourceProperties("AWS::EC2::LaunchTemplate", {
            LaunchTemplateData: Match.objectLike({
                MetadataOptions: Match.objectLike({ HttpTokens: "required", HttpPutResponseHopLimit: 2 }),
                BlockDeviceMappings: [Match.objectLike({ DeviceName: "/dev/xvda" })],
            }),
        });
    });

    test("keeps the AL2 GPU AMI below 1.33 so existing node groups aren't replaced", async () => {
        const template = Template.fromStack(await builder({ kubernetesVersion: KubernetesVersion.of("1.31") })
            .enableGpu().buildAsync(new cdk.App(), 'gpu-al2'));
        template.hasResourceProperties("AWS::EKS::Nodegroup", { AmiType: "AL2_x86_64_GPU" });
        template.hasResourceProperties("AWS::EC2::LaunchTemplate", {
            LaunchTemplateData: Match.objectLike({ BlockDeviceMappings: [Match.objectLike({ DeviceName: "/dev/sda1" })] }),
        });
    });

    test("picks the Neuron AMI for Inferentia/Trainium and installs the Neuron stack", async () => {
        const template = Template.fromStack(await builder({ instanceClass: ec2.InstanceClass.INF2 })
            .enableNeuron().buildAsync(new cdk.App(), 'gpu-neuron'));
        template.hasResourceProperties("AWS::EKS::Nodegroup", { AmiType: "AL2023_x86_64_NEURON" });
        expect(charts(template)).toContain("neuron-helm-chart");
    });

    test("an explicit gpuAmiType wins (Bottlerocket sizes the data volume)", async () => {
        const template = Template.fromStack(await builder({ gpuAmiType: NodegroupAmiType.BOTTLEROCKET_X86_64_NVIDIA })
            .enableGpu().buildAsync(new cdk.App(), 'gpu-br'));
        template.hasResourceProperties("AWS::EKS::Nodegroup", { AmiType: "BOTTLEROCKET_x86_64_NVIDIA" });
        template.hasResourceProperties("AWS::EC2::LaunchTemplate", {
            LaunchTemplateData: Match.objectLike({ BlockDeviceMappings: [Match.objectLike({ DeviceName: "/dev/xvdb" })] }),
        });
    });

    test("enableGpuDra + enableEfaDra add the networking addons once", async () => {
        const template = Template.fromStack(await builder({ instanceClass: ec2.InstanceClass.P5, instanceSize: ec2.InstanceSize.XLARGE48 })
            .enableGpuDra().enableEfaDra().buildAsync(new cdk.App(), 'gpu-dra-efa'));
        const installed = charts(template);
        expect(installed.filter(c => c === "aws-load-balancer-controller")).toHaveLength(1);
        expect(installed).toEqual(expect.arrayContaining(["gpu-operator", "aws-dranet"]));
        template.hasResourceProperties("Custom::AWSCDK-EKS-HelmChart", {
            Chart: "gpu-operator",
            Values: Match.serializedJson(Match.objectLike({ gpuCluster: { deployCR: true } })),
        });
    });

    test("DRA features require Kubernetes 1.34", async () => {
        expect(() => builder({ kubernetesVersion: KubernetesVersion.of("1.33") }).enableGpuDra())
            .toThrow(/enableGpuDra requires Kubernetes 1.34.0/);
        expect(() => builder({ kubernetesVersion: KubernetesVersion.of("1.33") }).enableEfaDra())
            .toThrow(/enableEfaDra requires Kubernetes 1.34.0/);
    });

    test("withKarpenter adds a NodePool for the instance class and turns on DRA gates for enabled drivers", async () => {
        const template = Template.fromStack(await builder()
            .enableGpuDra()
            .withKarpenter({ capacityTypes: ["on-demand", "spot"] })
            .buildAsync(new cdk.App(), 'gpu-karpenter'));

        const karpenter: any = Object.values(template.findResources("Custom::AWSCDK-EKS-HelmChart", { Properties: { Chart: "karpenter" } }))[0];
        // Values are an Fn::Join (cluster endpoint tokens); strip the escaping for a substring check.
        expect(JSON.stringify(karpenter.Properties.Values).replace(/\\/g, "")).toContain('"awsFeatureGates":{"draNVIDIAGPU":true}');
        const manifests = Object.values(template.findResources("Custom::AWSCDK-EKS-KubernetesResource"))
            .map((r: any) => JSON.stringify(r.Properties.Manifest).replace(/\\/g, ""));
        const nodePool = manifests.find(m => m.includes('"kind":"NodePool"'))!;
        expect(nodePool).toContain('"key":"karpenter.k8s.aws/instance-family","operator":"In","values":["g6"]');
        expect(nodePool).toContain('"values":["on-demand","spot"]');
        const nodeClass = manifests.find(m => m.includes('"apiVersion":"karpenter.k8s.aws/v1","kind":"EC2NodeClass"'))!;
        expect(nodeClass).toContain('"alias":"al2023@latest"');
        expect(nodeClass).toContain('gpu-karpenter/gpu-karpenter-vpc/PrivateSubnet*');
        expect(nodeClass).toContain('"aws:eks:cluster-name":"gpu-karpenter"');
    });

    test("withKarpenter without DRA leaves the DRA gates off", async () => {
        const template = Template.fromStack(await builder().enableGpu().withKarpenter().buildAsync(new cdk.App(), 'gpu-karpenter-plain'));
        const chart: any = Object.values(template.findResources("Custom::AWSCDK-EKS-HelmChart", { Properties: { Chart: "karpenter" } }))[0];
        expect(JSON.stringify(chart.Properties.Values)).not.toContain("awsFeatureGates");
    });

    test("gpuClusterProvider gives another builder the GPU node group", async () => {
        const stack = await blueprints.EksBlueprint.builder()
            .account("123456789012").region("us-west-2")
            .clusterProvider(GpuBuilder.gpuClusterProvider({
                kubernetesVersion: KubernetesVersion.V1_34,
                instanceClass: ec2.InstanceClass.G6,
                instanceSize: ec2.InstanceSize.XLARGE2,
            }))
            .addOns(new blueprints.GpuOperatorAddon())
            .buildAsync(new cdk.App(), 'other-builder-on-gpu');
        Template.fromStack(stack).hasResourceProperties("AWS::EKS::Nodegroup", { AmiType: "AL2023_x86_64_NVIDIA" });
    });
});
