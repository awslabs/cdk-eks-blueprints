import * as cdk from 'aws-cdk-lib';
import { KubernetesVersion } from 'aws-cdk-lib/aws-eks';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as blueprints from '../lib';
import { DraValidationMode, NeuronDeviceManagement } from '../lib';
import { userLog } from '../lib/utils/log-utils';

const neuronMonitorAddOnProps = {
    namespace: "test-namespace",
    imageTag: "1.0.0",
    port: 9010
  } as blueprints.NeuronMonitorAddOnProps;

const baseBuilder = () =>
    blueprints.EksBlueprint.builder().account("123567891").region('us-west-1');

const HELM_CHART_PROPS = Match.objectLike({
    Chart: "neuron-helm-chart",
    Namespace: "kube-system",
    Repository: "oci://public.ecr.aws/neuron/neuron-helm-chart",
    Release: "neuron-helm-chart",
});

describe('Unit tests for Neuron addon', () => {

    let warnSpy: jest.SpyInstance;

    beforeEach(() => {
        warnSpy = jest.spyOn(userLog, 'warn').mockImplementation(() => undefined as any);
    });

    afterEach(() => {
        warnSpy.mockRestore();
    });

    test("Neuron Monitor fails without the Neuron addon dependency", () => {
        const app = new cdk.App();

        const blueprint = baseBuilder()
            .version("auto")
            .addOns(new blueprints.NeuronMonitorAddOn(neuronMonitorAddOnProps));

        expect(()=> {
            blueprint.build(app, 'neuron-monitor-missing-dependency');
        }).toThrow("Missing a dependency for NeuronAddOn for neuron-monitor-missing-dependency");
    });

    test("Device plugin mode (default) deploys the neuron-helm-chart", () => {
        const app = new cdk.App();

        const stack = baseBuilder()
            .version("auto")
            .addOns(new blueprints.NeuronAddOn())
            .build(app, 'neuron-device-plugin-succeeds');

        Template.fromStack(stack).hasResource("Custom::AWSCDK-EKS-HelmChart", { Properties: HELM_CHART_PROPS });
    });

    test("Deprecated NeuronDevicePluginAddOn alias still deploys the chart", () => {
        const app = new cdk.App();

        const stack = baseBuilder()
            .version("auto")
            .addOns(new blueprints.NeuronDevicePluginAddOn())
            .build(app, 'neuron-alias-succeeds');

        Template.fromStack(stack).hasResource("Custom::AWSCDK-EKS-HelmChart", { Properties: HELM_CHART_PROPS });
    });

    test("Neuron Monitor deploys alongside the Neuron addon", () => {
        const app = new cdk.App();

        const blueprint = baseBuilder()
            .version("auto")
            .addOns(new blueprints.NeuronAddOn())
            .addOns(new blueprints.NeuronMonitorAddOn(neuronMonitorAddOnProps))
            .build(app, 'neuron-monitor-stack-succeeds');

        expect(blueprint).toBeDefined();
    });

    test("Device plugin mode has no minimum Kubernetes version", () => {
        const app = new cdk.App();

        const stack = baseBuilder()
            .version(KubernetesVersion.V1_33)
            .addOns(new blueprints.NeuronAddOn())
            .build(app, 'neuron-device-plugin-old-version');

        expect(stack).toBeDefined();
    });

    test("DRA mode deploys the neuron-helm-chart on 1.34", () => {
        const app = new cdk.App();

        const stack = baseBuilder()
            .version(KubernetesVersion.V1_34)
            .addOns(new blueprints.NeuronAddOn({ deviceManagement: NeuronDeviceManagement.DRA }))
            .build(app, 'neuron-dra-succeeds');

        Template.fromStack(stack).hasResource("Custom::AWSCDK-EKS-HelmChart", {
            Properties: Match.objectLike({
                Chart: "neuron-helm-chart",
                Repository: "oci://public.ecr.aws/neuron/neuron-helm-chart",
                Version: "1.11.2",
                Values: Match.serializedJson(Match.objectLike({
                    draDriver: { enabled: true },
                    devicePlugin: { enabled: false },
                })),
            }),
        });
    });

    test("DRA mode fails below Kubernetes 1.34 (default ERROR mode)", () => {
        const app = new cdk.App();

        const blueprint = baseBuilder()
            .version(KubernetesVersion.V1_33)
            .addOns(new blueprints.NeuronAddOn({ deviceManagement: NeuronDeviceManagement.DRA }));

        expect(() => {
            blueprint.build(app, 'neuron-dra-version-error');
        }).toThrow(/requires Amazon EKS Kubernetes 1\.34\.0 or later/);
    });

    test("DRA mode WARN logs instead of throwing below 1.34", () => {
        const app = new cdk.App();

        const stack = baseBuilder()
            .version(KubernetesVersion.V1_33)
            .addOns(new blueprints.NeuronAddOn({
                deviceManagement: NeuronDeviceManagement.DRA,
                validationMode: DraValidationMode.WARN,
            }))
            .build(app, 'neuron-dra-version-warn');

        expect(stack).toBeDefined();
        expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining("requires Amazon EKS Kubernetes 1.34.0 or later"));
    });

    test("DRA mode warns (not throws) on Karpenter coexistence even in default mode", async () => {
        const app = new cdk.App();

        // Karpenter static capacity is a supported/recommended DRA path.
        const stack = await baseBuilder()
            .version(KubernetesVersion.V1_34)
            .addOns(
                new blueprints.KarpenterV1AddOn(),
                new blueprints.NeuronAddOn({ deviceManagement: NeuronDeviceManagement.DRA }))
            .buildAsync(app, 'neuron-dra-karpenter-default');

        expect(stack).toBeDefined();
        expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining("Karpenter is scheduled"));
    });

    test("DRA mode warns on Karpenter coexistence in WARN mode", async () => {
        const app = new cdk.App();

        const stack = await baseBuilder()
            .version(KubernetesVersion.V1_34)
            .addOns(
                new blueprints.KarpenterV1AddOn(),
                new blueprints.NeuronAddOn({
                    deviceManagement: NeuronDeviceManagement.DRA,
                    validationMode: DraValidationMode.WARN,
                }))
            .buildAsync(app, 'neuron-dra-karpenter-warn');

        expect(stack).toBeDefined();
        expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining("Karpenter is scheduled"));
    });

    test("DRA mode still warns when Karpenter dynamic DRA is enabled (Neuron not covered)", async () => {
        const app = new cdk.App();

        await baseBuilder()
            .version(KubernetesVersion.V1_34)
            .addOns(
                new blueprints.KarpenterV1AddOn({ dra: { nvidiaGpu: true, efa: true } }),
                new blueprints.NeuronAddOn({ deviceManagement: NeuronDeviceManagement.DRA }))
            .buildAsync(app, 'neuron-dra-karpenter-dynamic');

        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("not Neuron"));
    });
});
