import * as cdk from 'aws-cdk-lib';
import { KubernetesVersion } from 'aws-cdk-lib/aws-eks';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as blueprints from '../lib';
import { DraValidationMode } from '../lib';
import { userLog } from '../lib/utils/log-utils';

const baseBuilder = () =>
    blueprints.EksBlueprint.builder().account("123456789012").region("us-west-1");

describe('Unit tests for EFA DRA driver (DRANET) addon', () => {

    let warnSpy: jest.SpyInstance;

    beforeEach(() => {
        warnSpy = jest.spyOn(userLog, 'warn').mockImplementation(() => undefined as any);
    });

    afterEach(() => {
        warnSpy.mockRestore();
    });

    test("Deploys the DRANET Helm chart on a supported (1.34) cluster", () => {
        const app = new cdk.App();

        const stack = baseBuilder()
            .version(KubernetesVersion.V1_34)
            .addOns(new blueprints.DranetAddOn())
            .build(app, 'dranet-happy-path');

        const template = Template.fromStack(stack);
        template.hasResource("Custom::AWSCDK-EKS-HelmChart", {
            Properties: Match.objectLike({
                Chart: "aws-dranet",
                Namespace: "kube-system",
                Repository: "https://aws.github.io/eks-charts",
                Release: "aws-dranet",
                Version: "1.0.3",
            }),
        });
    });

    test("Creates the EFA DeviceClass by default and honors a custom name", () => {
        const app = new cdk.App();

        const stack = baseBuilder()
            .version(KubernetesVersion.V1_34)
            .addOns(new blueprints.DranetAddOn({ deviceClassName: "efa.custom.example" }))
            .build(app, 'dranet-deviceclass');

        Template.fromStack(stack).hasResourceProperties("Custom::AWSCDK-EKS-HelmChart", Match.objectLike({
            Values: Match.serializedJson(Match.objectLike({
                deviceClass: { create: true, name: "efa.custom.example" },
            })),
        }));
    });

    test("Can disable EFA DeviceClass creation", () => {
        const app = new cdk.App();

        const stack = baseBuilder()
            .version(KubernetesVersion.V1_34)
            .addOns(new blueprints.DranetAddOn({ createDeviceClass: false }))
            .build(app, 'dranet-deviceclass-disabled');

        Template.fromStack(stack).hasResourceProperties("Custom::AWSCDK-EKS-HelmChart", Match.objectLike({
            Values: Match.serializedJson(Match.objectLike({
                deviceClass: { create: false },
            })),
        }));
    });

    test("Fails on a Kubernetes version below 1.34 (default ERROR mode)", () => {
        const app = new cdk.App();

        const blueprint = baseBuilder()
            .version(KubernetesVersion.V1_33)
            .addOns(new blueprints.DranetAddOn());

        expect(() => {
            blueprint.build(app, 'dranet-version-error');
        }).toThrow(/requires Amazon EKS Kubernetes 1\.34\.0 or later/);
    });

    test("WARN mode logs instead of throwing on an unsupported version", () => {
        const app = new cdk.App();

        const stack = baseBuilder()
            .version(KubernetesVersion.V1_33)
            .addOns(new blueprints.DranetAddOn({ validationMode: DraValidationMode.WARN }))
            .build(app, 'dranet-version-warn');

        expect(stack).toBeDefined();
        expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining("requires Amazon EKS Kubernetes 1.34.0 or later"));
    });

    test("SKIP mode neither throws nor warns on an unsupported version", () => {
        const app = new cdk.App();

        const stack = baseBuilder()
            .version(KubernetesVersion.V1_33)
            .addOns(new blueprints.DranetAddOn({ validationMode: DraValidationMode.SKIP }))
            .build(app, 'dranet-version-skip');

        expect(stack).toBeDefined();
        expect(warnSpy).not.toHaveBeenCalledWith(
            expect.stringContaining("requires Amazon EKS Kubernetes"));
    });

    test("Karpenter coexistence warns (not throws) even in default ERROR mode", async () => {
        const app = new cdk.App();

        // Karpenter static capacity is a supported/recommended DRA configuration, so
        // coexistence must be an informational warning, never a synth-blocking error.
        const stack = await baseBuilder()
            .version(KubernetesVersion.V1_34)
            .addOns(new blueprints.KarpenterV1AddOn(), new blueprints.DranetAddOn())
            .buildAsync(app, 'dranet-karpenter-default');

        expect(stack).toBeDefined();
        expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining("Karpenter is scheduled"));
    });

    test("Karpenter coexistence only warns in WARN mode", async () => {
        const app = new cdk.App();

        const stack = await baseBuilder()
            .version(KubernetesVersion.V1_34)
            .addOns(
                new blueprints.KarpenterV1AddOn(),
                new blueprints.DranetAddOn({ validationMode: DraValidationMode.WARN }))
            .buildAsync(app, 'dranet-karpenter-warn');

        expect(stack).toBeDefined();
        expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining("Karpenter is scheduled"));
    });

    test("No Karpenter warning when Karpenter dynamic EFA DRA is enabled", async () => {
        const app = new cdk.App();

        await baseBuilder()
            .version(KubernetesVersion.V1_34)
            .addOns(new blueprints.KarpenterV1AddOn({ dra: { efa: true } }), new blueprints.DranetAddOn())
            .buildAsync(app, 'dranet-karpenter-dynamic');

        expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("Karpenter is scheduled"));
    });

    test("Karpenter enableDRA umbrella value covers EFA", async () => {
        const app = new cdk.App();

        await baseBuilder()
            .version(KubernetesVersion.V1_34)
            .addOns(
                new blueprints.KarpenterV1AddOn({ values: { settings: { enableDRA: true } } }),
                new blueprints.DranetAddOn())
            .buildAsync(app, 'dranet-karpenter-umbrella');

        expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("Karpenter is scheduled"));
    });
});
