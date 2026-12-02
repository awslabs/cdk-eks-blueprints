import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { KubernetesVersion } from 'aws-cdk-lib/aws-eks';
import * as blueprints from '../lib';
import * as yamlUtils from '../lib/utils/yaml-utils';

const baseBuilder = () =>
    blueprints.EksBlueprint.builder().account("123456789012").region("us-west-1").version("auto");

describe('Unit tests for Bifrost addon', () => {

    test("Deploys the bifrost OCI chart with a pinned image tag", () => {
        const app = new cdk.App();

        const stack = baseBuilder()
            .addOns(new blueprints.BifrostAddOn())
            .build(app, 'bifrost-default');

        const template = Template.fromStack(stack);
        template.hasResource("Custom::AWSCDK-EKS-HelmChart", {
            Properties: Match.objectLike({
                Chart: "bifrost",
                Repository: "oci://ghcr.io/maximhq/helm-charts/bifrost",
                Release: "bifrost",
            }),
        });
        // image.tag has no chart default, so the addon must always set it.
        template.hasResourceProperties("Custom::AWSCDK-EKS-HelmChart", Match.objectLike({
            Values: Match.serializedJson(Match.objectLike({
                image: { tag: "v2.4.0" },
                storage: { mode: "sqlite" },
            })),
        }));
    });

    test("postgres storage mode is passed through", () => {
        const app = new cdk.App();

        const stack = baseBuilder()
            .addOns(new blueprints.BifrostAddOn({ storageMode: "postgres", imageTag: "v2.4.0" }))
            .build(app, 'bifrost-postgres');

        Template.fromStack(stack).hasResourceProperties("Custom::AWSCDK-EKS-HelmChart", Match.objectLike({
            Values: Match.serializedJson(Match.objectLike({
                storage: { mode: "postgres" },
            })),
        }));
    });

    test("admin credentials and encryption key sync from Secrets Manager via Pod Identity", async () => {
        const loadSpy = jest.spyOn(yamlUtils, 'loadExternalYaml').mockReturnValue(
            [{ apiVersion: "v1", kind: "ServiceAccount", metadata: { name: "csi-secrets-store-provider-aws", namespace: "kube-system" } }] as any);

        const stack = await blueprints.EksBlueprint.builder().account("123456789012").region("us-west-2")
            .version(KubernetesVersion.V1_34)
            .addOns(
                new blueprints.SecretsStoreAddOn(),
                new blueprints.EksPodIdentityAgentAddOn(),
                new blueprints.BifrostAddOn({
                    adminCredentialsSecretName: "prod/bifrost/admin",
                    encryptionKeySecretName: "prod/bifrost/encryption-key",
                }))
            .buildAsync(new cdk.App(), 'bifrost-auth');
        loadSpy.mockRestore();

        const template = Template.fromStack(stack);
        template.hasResourceProperties("Custom::AWSCDK-EKS-HelmChart", Match.objectLike({
            Chart: "bifrost",
            Values: Match.serializedJson(Match.objectLike({
                bifrost: Match.objectLike({
                    governance: {
                        authConfig: {
                            isEnabled: true,
                            existingSecret: "bifrost-admin-credentials",
                            usernameKey: "username",
                            passwordKey: "password",
                        },
                    },
                    encryptionKeySecret: { name: "bifrost-encryption-key", key: "encryption-key" },
                }),
                serviceAccount: { create: true, name: "bifrost" },
                volumeMounts: [{ name: "bifrost-secrets", mountPath: "/mnt/secrets-store/bifrost-secrets" }],
            })),
        }));
        template.hasResourceProperties("AWS::EKS::PodIdentityAssociation", { Namespace: "bifrost", ServiceAccount: "bifrost" });
        const spc = Object.values(template.findResources("Custom::AWSCDK-EKS-KubernetesResource"))
            .map((r: any) => JSON.stringify(r.Properties.Manifest).replace(/\\/g, ""))
            .find(m => m.includes('"kind":"SecretProviderClass"'))!;
        expect(spc).toContain('"objectName":"prod/bifrost/admin"');
        expect(spc).toContain('{"objectName":"bifrost-admin-credentials-password","key":"password"}');
    });
});
