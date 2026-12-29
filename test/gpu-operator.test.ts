import * as cdk from 'aws-cdk-lib';
import { KubernetesVersion } from 'aws-cdk-lib/aws-eks';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as blueprints from '../lib';
import { DraValidationMode } from '../lib';
import { userLog } from '../lib/utils/log-utils';

const baseBuilder = () =>
    blueprints.EksBlueprint.builder().account("123456789012").region("us-west-1");

describe('Unit tests for GPU Operator addon', () => {

    let warnSpy: jest.SpyInstance;

    beforeEach(() => {
        warnSpy = jest.spyOn(userLog, 'warn').mockImplementation(() => undefined as any);
    });

    afterEach(() => {
        warnSpy.mockRestore();
    });

    test("Device-plugin mode (default) deploys the gpu-operator chart", () => {
        const app = new cdk.App();

        const stack = baseBuilder()
            .version("auto")
            .addOns(new blueprints.GpuOperatorAddon())
            .build(app, 'gpu-operator-default');

        Template.fromStack(stack).hasResource("Custom::AWSCDK-EKS-HelmChart", {
            Properties: Match.objectLike({
                Chart: "gpu-operator",
                Repository: "https://nvidia.github.io/gpu-operator",
                Version: "v26.7.3",
            }),
        });
    });

    test("enableDra flips both CRs (gpuCluster on, clusterPolicy off)", () => {
        const app = new cdk.App();

        const stack = baseBuilder()
            .version(KubernetesVersion.V1_34)
            .addOns(new blueprints.GpuOperatorAddon({ enableDra: true }))
            .build(app, 'gpu-operator-dra');

        Template.fromStack(stack).hasResourceProperties("Custom::AWSCDK-EKS-HelmChart", Match.objectLike({
            Values: Match.serializedJson(Match.objectLike({
                gpuCluster: { deployCR: true },
                clusterPolicy: { deployCR: false },
                draDriver: { computeDomains: { enabled: true } },
                driver: { manager: { version: "v0.13.0" } },
            })),
        }));
    });

    test("enableDra leaves driver.manager alone when the operator doesn't manage the driver", () => {
        const stack = baseBuilder()
            .version(KubernetesVersion.V1_34)
            .addOns(new blueprints.GpuOperatorAddon({ enableDra: true, values: { driver: { enabled: false } } }))
            .build(new cdk.App(), 'gpu-operator-dra-ami-driver');

        Template.fromStack(stack).hasResourceProperties("Custom::AWSCDK-EKS-HelmChart", Match.objectLike({
            Values: Match.serializedJson(Match.objectLike({ driver: { enabled: false, manager: Match.absent() } })),
        }));
    });

    test("enableDra fails below Kubernetes 1.34 (default ERROR mode)", () => {
        const app = new cdk.App();

        const blueprint = baseBuilder()
            .version(KubernetesVersion.V1_33)
            .addOns(new blueprints.GpuOperatorAddon({ enableDra: true }));

        expect(() => {
            blueprint.build(app, 'gpu-operator-dra-version-error');
        }).toThrow(/'enableDra' requires Amazon EKS Kubernetes 1\.34\.0 or later/);
    });

    test("enableDra WARN mode logs instead of throwing below 1.34", () => {
        const app = new cdk.App();

        const stack = baseBuilder()
            .version(KubernetesVersion.V1_33)
            .addOns(new blueprints.GpuOperatorAddon({ enableDra: true, validationMode: DraValidationMode.WARN }))
            .build(app, 'gpu-operator-dra-version-warn');

        expect(stack).toBeDefined();
        expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining("requires Amazon EKS Kubernetes 1.34.0 or later"));
    });

    test("Device-plugin mode has no minimum Kubernetes version", () => {
        const app = new cdk.App();

        const stack = baseBuilder()
            .version(KubernetesVersion.V1_33)
            .addOns(new blueprints.GpuOperatorAddon())
            .build(app, 'gpu-operator-old-version');

        expect(stack).toBeDefined();
        expect(warnSpy).not.toHaveBeenCalledWith(
            expect.stringContaining("requires Amazon EKS Kubernetes"));
    });

    test("enableDra warns (not throws) on Karpenter coexistence even in default mode", async () => {
        const app = new cdk.App();

        // Karpenter static capacity is a supported/recommended DRA path.
        const stack = await baseBuilder()
            .version(KubernetesVersion.V1_34)
            .addOns(
                new blueprints.KarpenterV1AddOn(),
                new blueprints.GpuOperatorAddon({ enableDra: true }))
            .buildAsync(app, 'gpu-operator-dra-karpenter-default');

        expect(stack).toBeDefined();
        expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining("Karpenter is scheduled"));
    });

    test("enableDra warns on Karpenter coexistence in WARN mode", async () => {
        const app = new cdk.App();

        const stack = await baseBuilder()
            .version(KubernetesVersion.V1_34)
            .addOns(
                new blueprints.KarpenterV1AddOn(),
                new blueprints.GpuOperatorAddon({ enableDra: true, validationMode: DraValidationMode.WARN }))
            .buildAsync(app, 'gpu-operator-dra-karpenter-warn');

        expect(stack).toBeDefined();
        expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining("Karpenter is scheduled"));
    });

    test("enableDra does not warn when Karpenter dynamic NVIDIA DRA is enabled", async () => {
        const app = new cdk.App();

        await baseBuilder()
            .version(KubernetesVersion.V1_34)
            .addOns(
                new blueprints.KarpenterV1AddOn({ dra: { nvidiaGpu: true } }),
                new blueprints.GpuOperatorAddon({ enableDra: true }))
            .buildAsync(app, 'gpu-operator-dra-karpenter-dynamic');

        expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("Karpenter is scheduled"));
    });

    test("enableDra Karpenter check does not depend on addon order", async () => {
        const app = new cdk.App();

        await baseBuilder()
            .version(KubernetesVersion.V1_34)
            .addOns(
                new blueprints.GpuOperatorAddon({ enableDra: true }),
                new blueprints.KarpenterV1AddOn({ dra: { efa: true } }))
            .buildAsync(app, 'gpu-operator-dra-karpenter-order');

        // EFA gate alone does not cover NVIDIA GPUs.
        expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining("without dynamic DRA provisioning for the NVIDIA GPU driver"));
    });

    test("enableDra Karpenter warning is silenced in SKIP mode", async () => {
        const app = new cdk.App();

        await baseBuilder()
            .version(KubernetesVersion.V1_34)
            .addOns(
                new blueprints.KarpenterV1AddOn(),
                new blueprints.GpuOperatorAddon({ enableDra: true, validationMode: DraValidationMode.SKIP }))
            .buildAsync(app, 'gpu-operator-dra-karpenter-skip');

        expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("Karpenter is scheduled"));
    });
});
