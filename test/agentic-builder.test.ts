import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { KubernetesVersion } from 'aws-cdk-lib/aws-eks';
import { AgenticBuilder, AutomodeClusterProvider, GpuDeviceManagement, LiteLLMLayout, LlmGateway, SandboxRuntime } from '../lib';
import * as yamlUtils from '../lib/utils/yaml-utils';
import { userLog } from '../lib/utils/log-utils';

const build = (id: string, configure: (b: AgenticBuilder) => AgenticBuilder) =>
    configure(AgenticBuilder.builder().account("123456789012").region("us-west-1").version("auto"))
        .build(new cdk.App(), id);

// Patterns that sync secrets (LiteLLM, Bifrost with keys) finish asynchronously: wait for them.
const buildAsync = (id: string, configure: (b: AgenticBuilder) => AgenticBuilder) =>
    configure(AgenticBuilder.builder().account("123456789012").region("us-west-1").version("auto"))
        .buildAsync(new cdk.App(), id);

// agent-sandbox pulls released manifests over the network at synth; stub it.
const FAKE_SANDBOX_MANIFESTS = [
    { apiVersion: "v1", kind: "Namespace", metadata: { name: "agent-sandbox-system" } },
];

const LITELLM_DB = { host: "db.example.com", dbname: "litellm", credentialsSecretName: "litellm-db" };

describe('Unit tests for AgenticBuilder', () => {

    let loadSpy: jest.SpyInstance;

    beforeEach(() => {
        loadSpy = jest.spyOn(yamlUtils, 'loadExternalYaml').mockReturnValue(FAKE_SANDBOX_MANIFESTS as any);
    });

    afterEach(() => {
        loadSpy.mockRestore();
    });

    test("Serving pattern wires cert-manager + KServe (Standard)", () => {
        const stack = build('agentic-serving', b => b.enableServingPatternAddOns());

        const template = Template.fromStack(stack);
        template.hasResource("Custom::AWSCDK-EKS-HelmChart", {
            Properties: Match.objectLike({ Chart: "kserve-resources" }),
        });
        template.hasResourceProperties("Custom::AWSCDK-EKS-HelmChart", Match.objectLike({
            Chart: "kserve-resources",
            Values: Match.serializedJson(Match.objectLike({
                kserve: { controller: { deploymentMode: "Standard" } },
            })),
        }));
    });

    test("Gateway pattern wires LiteLLM", async () => {
        const stack = await buildAsync('agentic-gateway', b => b.withLiteLLMProps({ database: LITELLM_DB }).enableGatewayPatternAddOns());

        Template.fromStack(stack).hasResource("Custom::AWSCDK-EKS-HelmChart", {
            Properties: Match.objectLike({ Chart: "litellm" }),
        });
    });

    test("Gateway pattern without a LiteLLM database fails with a clear error", async () => {
        await expect(buildAsync('agentic-gateway-no-db', b => b.enableGatewayPatternAddOns()))
            .rejects.toThrow(/LiteLLMAddOn: `database` is required/);
    });

    test("withKServeProps overrides the deployment mode", () => {
        const stack = build('agentic-kserve-props', b => b
            .withKServeProps({ deploymentMode: undefined as any, enableGatewayApi: true })
            .enableServingPatternAddOns());

        Template.fromStack(stack).hasResourceProperties("Custom::AWSCDK-EKS-HelmChart", Match.objectLike({
            Chart: "kserve-resources",
            Values: Match.serializedJson(Match.objectLike({
                kserve: { controller: { gateway: { ingressGateway: { enableGatewayApi: true } } } },
            })),
        }));
    });

    test("withLiteLLMProps flows into the gateway pattern", async () => {
        const stack = await buildAsync('agentic-litellm-props', b => b
            .withLiteLLMProps({ database: LITELLM_DB, layout: LiteLLMLayout.MONOLITH })
            .enableGatewayPatternAddOns());

        Template.fromStack(stack).hasResourceProperties("Custom::AWSCDK-EKS-HelmChart", Match.objectLike({
            Chart: "litellm",
            Values: Match.serializedJson(Match.objectLike({
                monolith: { enabled: true },
                database: { writer: Match.objectLike({ host: "db.example.com", dbname: "litellm" }) },
            })),
        }));
    });

    test("GPU serving pattern defaults to the device plugin (no DRA GPUCluster CR)", () => {
        const stack = build('agentic-gpu-devplugin', b => b.enableGpuServingPatternAddOns());

        const template = Template.fromStack(stack);
        template.hasResource("Custom::AWSCDK-EKS-HelmChart", {
            Properties: Match.objectLike({ Chart: "gpu-operator" }),
        });
        template.hasResource("Custom::AWSCDK-EKS-HelmChart", {
            Properties: Match.objectLike({ Chart: "vllm-stack" }),
        });
        // Device-plugin mode must NOT flip on the DRA GPUCluster CR.
        const charts = template.findResources("Custom::AWSCDK-EKS-HelmChart");
        const gpuOperator = Object.values(charts).find((r: any) => r.Properties?.Chart === "gpu-operator") as any;
        expect(JSON.stringify(gpuOperator.Properties.Values)).not.toContain("gpuCluster");
    });

    test("GPU serving pattern in DRA mode flips the GPUCluster CR and omits vLLM (with a warning)", () => {
        const warnSpy = jest.spyOn(require('../lib/utils/log-utils').userLog, 'warn')
            .mockImplementation(() => undefined as any);

        const stack = build('agentic-gpu-dra', b =>
            b.enableGpuServingPatternAddOns(GpuDeviceManagement.DRA));

        const template = Template.fromStack(stack);
        template.hasResourceProperties("Custom::AWSCDK-EKS-HelmChart", Match.objectLike({
            Chart: "gpu-operator",
            Values: Match.serializedJson(Match.objectLike({
                gpuCluster: { deployCR: true },
                clusterPolicy: { deployCR: false },
            })),
        }));
        // vLLM cannot consume DRA GPUs, so it is omitted in DRA mode.
        const charts = template.findResources("Custom::AWSCDK-EKS-HelmChart");
        expect(Object.values(charts).some((r: any) => r.Properties?.Chart === "vllm-stack")).toBe(false);
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("cannot consume DRA GPUs"));

        warnSpy.mockRestore();
    });

    test("DRA GPU serving is rejected early on an Auto Mode cluster", () => {
        expect(() => {
            AgenticBuilder.builder({ isAutoModeCluster: true })
                .account("123456789012").region("us-west-1").version("auto")
                .enableGpuServingPatternAddOns(GpuDeviceManagement.DRA)
                .build(new cdk.App(), 'agentic-gpu-dra-automode');
        }).toThrow(/DRA is not supported on EKS Auto Mode/);
    });

    test("Sandbox pattern wires gVisor (RuntimeClass) without networking baseline", () => {
        const stack = build('agentic-sandbox', b => b.enableSandboxPatternAddOns());

        const resources = Template.fromStack(stack).findResources("Custom::AWSCDK-EKS-KubernetesResource");
        const manifests = Object.values(resources).map((r: any) => JSON.stringify(r.Properties?.Manifest ?? ""));
        expect(manifests.some(m => m.includes("RuntimeClass") && m.includes("runsc"))).toBe(true);
    });

    const autoModeBuild = (id: string, configure: (b: AgenticBuilder) => AgenticBuilder) =>
        configure(AgenticBuilder.builder({ isAutoModeCluster: true })
            .account("123456789012").region("us-west-2")
            .version(KubernetesVersion.of("1.36"))
            .clusterProvider(new AutomodeClusterProvider({})))
            .build(new cdk.App(), id);

    const autoModeBuildAsync = (id: string, configure: (b: AgenticBuilder) => AgenticBuilder) =>
        configure(AgenticBuilder.builder({ isAutoModeCluster: true })
            .account("123456789012").region("us-west-2")
            .version(KubernetesVersion.of("1.36"))
            .clusterProvider(new AutomodeClusterProvider({})))
            .buildAsync(new cdk.App(), id);

    const manifestsOf = (stack: cdk.Stack) => Object.values(
        Template.fromStack(stack).findResources("Custom::AWSCDK-EKS-KubernetesResource"))
        .map((r: any) => JSON.stringify(r.Properties?.Manifest ?? ""));

    test("Sandbox pattern defaults to Nitro Sandboxes (no gVisor) on Auto Mode", () => {
        const stack = autoModeBuild('agentic-sandbox-automode', b => b.enableSandboxPatternAddOns());

        const manifests = manifestsOf(stack);
        expect(manifests.some(m => m.includes("agent-sandbox-system"))).toBe(true);
        expect(manifests.some(m => m.includes("runsc"))).toBe(false);
    });

    test("Full pattern works on Auto Mode with Nitro Sandboxes", async () => {
        const stack = await autoModeBuildAsync('agentic-full-automode',
            b => b.withLiteLLMProps({ database: LITELLM_DB }).enableFullPatternAddOns());

        expect(manifestsOf(stack).some(m => m.includes("runsc"))).toBe(false);
        Template.fromStack(stack).hasResource("Custom::AWSCDK-EKS-HelmChart", {
            Properties: Match.objectLike({ Chart: "litellm" }),
        });
    });

    test("Explicit gVisor is rejected early on Auto Mode", () => {
        expect(() => autoModeBuild('agentic-sandbox-automode-gvisor',
            b => b.enableSandboxPatternAddOns(SandboxRuntime.GVISOR))
        ).toThrow(/SandboxRuntime.GVISOR is not supported on EKS Auto Mode/);
    });

    test("Explicit Nitro off Auto Mode warns (custom AMI required) instead of installing gVisor", () => {
        const warnSpy = jest.spyOn(userLog, 'warn').mockImplementation(() => undefined as any);

        const stack = AgenticBuilder.builder().account("123456789012").region("us-west-2")
            .version(KubernetesVersion.of("1.36"))
            .enableSandboxPatternAddOns(SandboxRuntime.NITRO)
            .build(new cdk.App(), 'agentic-sandbox-nitro-standard');

        expect(manifestsOf(stack).some(m => m.includes("runsc"))).toBe(false);
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("built into EKS Auto Mode only"));
        warnSpy.mockRestore();
    });

    test("Nitro on Kubernetes older than 1.36 fails at build", () => {
        expect(() => AgenticBuilder.builder({ isAutoModeCluster: true })
            .account("123456789012").region("us-west-2")
            .version(KubernetesVersion.of("1.35"))
            .clusterProvider(new AutomodeClusterProvider({}))
            .enableSandboxPatternAddOns()
            .build(new cdk.App(), 'agentic-sandbox-nitro-old')
        ).toThrow(/requires Kubernetes 1.36.0 or later/);
    });

    test("Gateway pattern can install Bifrost instead of LiteLLM", async () => {
        const stack = await buildAsync('agentic-gateway-bifrost', b => b
            .withBifrostProps({ adminCredentialsSecretName: "bifrost-admin" })
            .enableGatewayPatternAddOns(LlmGateway.BIFROST));

        const installed = Object.values(Template.fromStack(stack).findResources("Custom::AWSCDK-EKS-HelmChart"))
            .map((r: any) => r.Properties.Chart);
        expect(installed).toContain("bifrost");
        expect(installed).not.toContain("litellm");
    });

    test("Sandbox pattern can use Kata with withKataProps", () => {
        const stack = build('agentic-sandbox-kata', b => b
            .withKataProps({ nodeSelector: { "node.kubernetes.io/instance-type": "c8i.2xlarge" } })
            .enableSandboxPatternAddOns(SandboxRuntime.KATA));

        const template = Template.fromStack(stack);
        template.hasResourceProperties("Custom::AWSCDK-EKS-HelmChart", { Chart: "kata-deploy" });
        expect(manifestsOf(stack).some(m => m.includes("runsc"))).toBe(false);
    });

    test("Kata is rejected early on Auto Mode", () => {
        expect(() => autoModeBuild('agentic-sandbox-automode-kata',
            b => b.enableSandboxPatternAddOns(SandboxRuntime.KATA))
        ).toThrow(/SandboxRuntime.KATA is not supported on EKS Auto Mode/);
    });

    test("Gateway pattern adds the Secrets Store CSI driver and Pod Identity Agent for LiteLLM", async () => {
        const stack = await AgenticBuilder.builder().account("123456789012").region("us-west-1").version("auto")
            .withLiteLLMProps({ database: LITELLM_DB, masterKeySecretName: "prod/litellm/master-key" })
            .enableGatewayPatternAddOns()
            .buildAsync(new cdk.App(), 'agentic-gateway-secrets');

        const template = Template.fromStack(stack);
        template.hasResourceProperties("Custom::AWSCDK-EKS-HelmChart", { Chart: "secrets-store-csi-driver" });
        template.hasResourceProperties("AWS::EKS::Addon", { AddonName: "eks-pod-identity-agent" });
        expect(manifestsOf(stack).some(m => m.includes("SecretProviderClass") && m.includes("usePodIdentity"))).toBe(true);
    });
});
