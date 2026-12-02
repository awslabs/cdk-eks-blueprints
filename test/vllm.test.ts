import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { KubernetesVersion } from 'aws-cdk-lib/aws-eks';
import * as blueprints from '../lib';
import * as yamlUtils from '../lib/utils/yaml-utils';

const baseBuilder = () =>
    blueprints.EksBlueprint.builder().account("123456789012").region("us-west-1").version("auto");

describe('Unit tests for vLLM production-stack addon', () => {

    test("Deploys the vllm-stack chart and disables bundled monitoring by default", () => {
        const app = new cdk.App();

        const stack = baseBuilder()
            .addOns(new blueprints.VllmAddOn())
            .build(app, 'vllm-default');

        const template = Template.fromStack(stack);
        template.hasResource("Custom::AWSCDK-EKS-HelmChart", {
            Properties: Match.objectLike({
                Chart: "vllm-stack",
                Repository: "https://vllm-project.github.io/production-stack",
                Release: "vllm",
            }),
        });
        template.hasResourceProperties("Custom::AWSCDK-EKS-HelmChart", Match.objectLike({
            Values: Match.serializedJson(Match.objectLike({
                "kube-prometheus-stack": { enabled: false },
                "prometheus-adapter": { enabled: false },
                routerSpec: { enableRouter: true },
            })),
        }));
    });

    test("A model spec maps onto servingEngineSpec.modelSpec", () => {
        const app = new cdk.App();

        const stack = baseBuilder()
            .addOns(new blueprints.VllmAddOn({
                models: [{
                    name: "mistral",
                    modelURL: "mistralai/Mistral-7B-Instruct-v0.2",
                    requestGPU: 1,
                    hfTokenSecretName: "hf-token",
                }],
            }))
            .build(app, 'vllm-model');

        Template.fromStack(stack).hasResourceProperties("Custom::AWSCDK-EKS-HelmChart", Match.objectLike({
            Values: Match.serializedJson(Match.objectLike({
                servingEngineSpec: Match.objectLike({
                    modelSpec: Match.arrayWith([Match.objectLike({
                        name: "mistral",
                        modelURL: "mistralai/Mistral-7B-Instruct-v0.2",
                        requestCPU: 6,
                        requestMemory: "16Gi",
                        requestGPU: 1,
                        tag: "v0.34.0",
                        hf_token: { secretName: "hf-token", secretKey: "HF_TOKEN" },
                    })]),
                }),
            })),
        }));
    });

    test("apiKeySecretName syncs the key from Secrets Manager into router and engines via Pod Identity", async () => {
        const loadSpy = jest.spyOn(yamlUtils, 'loadExternalYaml').mockReturnValue(
            [{ apiVersion: "v1", kind: "ServiceAccount", metadata: { name: "csi-secrets-store-provider-aws", namespace: "kube-system" } }] as any);

        const stack = await blueprints.EksBlueprint.builder().account("123456789012").region("us-west-2")
            .version(KubernetesVersion.V1_34)
            .addOns(
                new blueprints.SecretsStoreAddOn(),
                new blueprints.EksPodIdentityAgentAddOn(),
                new blueprints.VllmAddOn({
                    apiKeySecretName: "prod/vllm/api-key",
                    models: [{ name: "llama", modelURL: "meta-llama/Llama-3.1-8B-Instruct" }],
                }))
            .buildAsync(new cdk.App(), 'vllm-apikey');
        loadSpy.mockRestore();

        const template = Template.fromStack(stack);
        const mount = { name: "vllm-secrets", mountPath: "/mnt/secrets-store/vllm-secrets" };
        template.hasResourceProperties("Custom::AWSCDK-EKS-HelmChart", Match.objectLike({
            Chart: "vllm-stack",
            Values: Match.serializedJson(Match.objectLike({
                servingEngineSpec: Match.objectLike({
                    vllmApiKey: { secretName: "vllm-api-key", secretKey: "VLLM_API_KEY" },
                    modelSpec: [Match.objectLike({ serviceAccountName: "vllm-engine", extraVolumeMounts: [mount] })],
                }),
                routerSpec: Match.objectLike({ extraVolumeMounts: [mount] }),
            })),
        }));
        const associations = Object.values(template.findResources("AWS::EKS::PodIdentityAssociation"))
            .map((r: any) => r.Properties.ServiceAccount).sort();
        expect(associations).toEqual(["vllm-engine", "vllm-router-service-account"]);
    });
});
