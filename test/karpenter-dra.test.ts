import * as cdk from 'aws-cdk-lib';
import { KubernetesVersion } from 'aws-cdk-lib/aws-eks';
import { Template } from 'aws-cdk-lib/assertions';
import * as blueprints from '../lib';
import { userLog } from '../lib/utils/log-utils';

const baseBuilder = () =>
    blueprints.EksBlueprint.builder().account("123456789012").region("us-west-1");

const nodePoolSpec: blueprints.NodePoolV1Spec = {
    requirements: [{ key: "karpenter.k8s.aws/instance-family", operator: "In", values: ["g6"] }],
};
const ec2NodeClassSpec: blueprints.Ec2NodeClassV1Spec = {
    amiFamily: "AL2023",
    amiSelectorTerms: [{ alias: "al2023@latest" }],
    subnetSelectorTerms: [{ tags: { "Name": "subnet" } }],
    securityGroupSelectorTerms: [{ tags: { "Name": "sg" } }],
};

function karpenterValues(stack: cdk.Stack): string {
    const charts = Template.fromStack(stack).findResources("Custom::AWSCDK-EKS-HelmChart", {
        Properties: { Chart: "karpenter" },
    });
    // Values are an Fn::Join of escaped JSON; strip the escaping for substring checks.
    return JSON.stringify(Object.values(charts).pop()?.Properties?.Values).replace(/\\/g, "");
}

function manifests(stack: cdk.Stack): string {
    return JSON.stringify(Template.fromStack(stack).findResources("Custom::AWSCDK-EKS-KubernetesResource"));
}

describe('KarpenterV1AddOn DRA dynamic provisioning', () => {

    let warnSpy: jest.SpyInstance;

    beforeEach(() => {
        warnSpy = jest.spyOn(userLog, 'warn').mockImplementation(() => undefined as any);
    });

    afterEach(() => {
        warnSpy.mockRestore();
    });

    test("defaults to Karpenter 1.15.3 with no DRA gates", async () => {
        const app = new cdk.App();
        const stack = await baseBuilder()
            .version(KubernetesVersion.V1_34)
            .addOns(new blueprints.KarpenterV1AddOn())
            .buildAsync(app, 'karpenter-dra-default');

        Template.fromStack(stack).hasResourceProperties("Custom::AWSCDK-EKS-HelmChart", {
            Chart: "karpenter", Version: "1.15.3",
        });
        expect(karpenterValues(stack)).not.toContain("awsFeatureGates");
    });

    test("maps dra props onto the AWS feature gates", async () => {
        const app = new cdk.App();
        const stack = await baseBuilder()
            .version(KubernetesVersion.V1_34)
            .addOns(
                new blueprints.KarpenterV1AddOn({ dra: { nvidiaGpu: true, efa: true } }),
                new blueprints.GpuOperatorAddon({ enableDra: true }),
                new blueprints.DranetAddOn())
            .buildAsync(app, 'karpenter-dra-gates');

        const values = karpenterValues(stack);
        expect(values).toContain('"awsFeatureGates":{"draNVIDIAGPU":true,"draEFA":true}');
        expect(values).not.toContain("enableDRA");
        expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("is not in this blueprint"));
    });

    test("warns when a DRA gate is on but the matching driver addon is missing", async () => {
        const app = new cdk.App();
        await baseBuilder()
            .version(KubernetesVersion.V1_34)
            .addOns(new blueprints.KarpenterV1AddOn({ dra: { nvidiaGpu: true, efa: true } }))
            .buildAsync(app, 'karpenter-dra-missing-driver');

        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("no GpuOperatorAddon is in this blueprint"));
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("no EFA DRA driver add-on (DRANET) is in this blueprint"));
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("matched by id"));
    });

    test("rejects Karpenter versions older than 1.15", () => {
        const app = new cdk.App();
        expect(() => baseBuilder()
            .version(KubernetesVersion.V1_34)
            .addOns(new blueprints.KarpenterV1AddOn({ version: "1.14.0", dra: { nvidiaGpu: true } }))
            .build(app, 'karpenter-dra-old-version')
        ).toThrow(/requires Karpenter >= 1.15.0/);
    });

    test("rejects Kubernetes older than 1.34", () => {
        const app = new cdk.App();
        expect(() => baseBuilder()
            .version(KubernetesVersion.V1_33)
            .addOns(new blueprints.KarpenterV1AddOn({ dra: { efa: true } }))
            .build(app, 'karpenter-dra-old-k8s')
        ).toThrow(/requires Kubernetes >= 1.34.0/);
    });

    test("rejects combining dra gates with settings.enableDRA", () => {
        const app = new cdk.App();
        expect(() => baseBuilder()
            .version(KubernetesVersion.V1_34)
            .addOns(new blueprints.KarpenterV1AddOn({
                dra: { nvidiaGpu: true },
                values: { settings: { enableDRA: true } },
            }))
            .build(app, 'karpenter-dra-umbrella-conflict')
        ).toThrow(/cannot be combined with `values.settings.enableDRA`/);
    });

    test("nvidiaConsumableCapacity requires Kubernetes 1.36", () => {
        const app = new cdk.App();
        expect(() => baseBuilder()
            .version(KubernetesVersion.V1_34)
            .addOns(new blueprints.KarpenterV1AddOn({
                nodePoolSpec, ec2NodeClassSpec,
                dra: { nvidiaGpu: true, nvidiaConsumableCapacity: 4 },
            }))
            .build(app, 'karpenter-dra-consumable-old-k8s')
        ).toThrow(/requires Kubernetes >= 1.36.0/);
    });

    test("nvidiaConsumableCapacity requires the NVIDIA gate", () => {
        const app = new cdk.App();
        expect(() => baseBuilder()
            .version(KubernetesVersion.of("1.36"))
            .addOns(new blueprints.KarpenterV1AddOn({
                nodePoolSpec, ec2NodeClassSpec,
                dra: { nvidiaConsumableCapacity: 4 },
            }))
            .build(app, 'karpenter-dra-consumable-no-gate')
        ).toThrow(/requires NVIDIA GPU DRA/);
    });

    test("nvidiaConsumableCapacity annotates the default EC2NodeClass", async () => {
        const app = new cdk.App();
        const stack = await baseBuilder()
            .version(KubernetesVersion.of("1.36"))
            .addOns(new blueprints.KarpenterV1AddOn({
                nodePoolSpec, ec2NodeClassSpec,
                dra: { nvidiaGpu: true, nvidiaConsumableCapacity: 4 },
            }))
            .buildAsync(app, 'karpenter-dra-consumable');

        expect(manifests(stack)).toContain('karpenter.k8s.aws/nvidia-consumable-capacity\\":\\"4\\"');
    });

    const consumableCapacityError = 'KarpenterV1AddOnProps.dra.nvidiaConsumableCapacity must be "disabled", "memory", "unlimited", or a whole number of 1 or more.';

    test.each([0, -1, 2.5, "auto", "4"])("rejects nvidiaConsumableCapacity %p at synth", (value) => {
        const app = new cdk.App();
        let error: any;
        try {
            baseBuilder()
                .version(KubernetesVersion.of("1.36"))
                .addOns(new blueprints.KarpenterV1AddOn({
                    nodePoolSpec, ec2NodeClassSpec,
                    dra: { nvidiaGpu: true, nvidiaConsumableCapacity: value as any },
                }))
                .build(app, `karpenter-dra-consumable-bad-${String(value).replace(/[^a-z0-9]/gi, "x")}`);
        } catch (e) {
            error = e;
        }
        // A ZodError, like the other prop constraints; its message is the JSON list of issues.
        expect(error?.issues?.map((i: any) => i.message)).toEqual([consumableCapacityError]);
    });

    test.each(["disabled", "memory", "unlimited", 1])("accepts nvidiaConsumableCapacity %p", async (value) => {
        const app = new cdk.App();
        const stack = await baseBuilder()
            .version(KubernetesVersion.of("1.36"))
            .addOns(new blueprints.KarpenterV1AddOn({
                nodePoolSpec, ec2NodeClassSpec,
                dra: { nvidiaGpu: true, nvidiaConsumableCapacity: value as any },
            }))
            .buildAsync(app, `karpenter-dra-consumable-ok-${value}`);
        expect(manifests(stack)).toContain(`karpenter.k8s.aws/nvidia-consumable-capacity\\":\\"${value}\\"`);
    });
});

test("Karpenter controller policy allows ec2:RebootInstances for RebootForRepair", () => {
    const stack = baseBuilder()
        .version(KubernetesVersion.V1_34)
        .addOns(new blueprints.KarpenterV1AddOn())
        .build(new cdk.App(), 'karpenter-reboot-iam');
    const policies = JSON.stringify(Template.fromStack(stack).findResources("AWS::IAM::Policy"))
        + JSON.stringify(Template.fromStack(stack).findResources("AWS::IAM::ManagedPolicy"));
    expect(policies).toMatch(/"ec2:TerminateInstances","ec2:RebootInstances","ec2:DeleteLaunchTemplate"/);
});
