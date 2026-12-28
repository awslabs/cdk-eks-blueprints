import * as cdk from "aws-cdk-lib";
import * as blueprints from "../lib";
import {
    ClusterAddOn,
    ClusterInfo,
    GenerateSecretManagerProvider,
    SecretProviderClass,
    SecretsStoreAddOn
} from "../lib";
import {IdentityType, ServiceAccount} from "aws-cdk-lib/aws-eks";
import * as iam from "aws-cdk-lib/aws-iam";
import { Match, Template } from "aws-cdk-lib/assertions";
import * as yamlUtils from "../lib/utils/yaml-utils";

class PodIdentitySecretAddon implements ClusterAddOn {
    public deploy(clusterInfo: ClusterInfo): void {
        const role = new iam.Role(clusterInfo.cluster.stack, "pod-role", {
            assumedBy: new iam.ServicePrincipal("pods.eks.amazonaws.com"),
        });
        blueprints.syncSecretsManagerSecrets(clusterInfo, { roles: [role], namespace: "acme" }, "acme-secrets", [
            { secretsManagerName: "prod/acme/api-key", kubernetesSecretName: "acme-api-key", keys: "api-key" },
            { secretsManagerName: "prod/acme/db", kubernetesSecretName: "acme-db", keys: { username: "username", password: "password" } },
        ]);
    }
}

class PodIdentityServiceAccountSecretAddon implements ClusterAddOn {
    public deploy(clusterInfo: ClusterInfo): void {
        // What createServiceAccount(..., "pod-identity") builds: CDK adds an `Association` child.
        const sa = clusterInfo.cluster.addServiceAccount("pi-sa", { name: "acme-pi-sa", namespace: "acme", identityType: IdentityType.POD_IDENTITY });
        new SecretProviderClass(clusterInfo, sa, "acme-pi-sa-secrets",
            { secretProvider: new GenerateSecretManagerProvider("acme-pi-secret", "pi-secret-name") });
    }
}

class TestSecretAddon implements ClusterAddOn {
    public deploy(clusterInfo: ClusterInfo): void {
        const sa = new ServiceAccount(clusterInfo.cluster.stack, "sa", {name: "acme-sa", cluster: clusterInfo.cluster});
        new SecretProviderClass(clusterInfo, sa, "acme-aws-secrets",
            {
                secretProvider: new GenerateSecretManagerProvider("acme-secret", "real-secret-name"),
                kubernetesSecret: {
                    secretName: "real-secret-name",
                    secretAlias: "aliased-secret-name",
                }
            }
        );
    }
}

describe('Unit tests for SecretProviderClass', () => {

    test("SecretProviderClass contains objectAlas when configured.", async () => {

        const app = new cdk.App();
        const stack = new blueprints.EksBlueprint(app, {
            id: 'MySecretTestStack',
            version: "auto",
            addOns: [
                new SecretsStoreAddOn(),
                new TestSecretAddon(),
            ],
            });

        const stackResolved = await stack.waitForAsyncTasks();
        const template = app.synth().getStackArtifact(stackResolved.artifactId).template;
        const stringTemplate = JSON.stringify(template);
        const expectedSubstring = "\\\\\\\"objectAlias\\\\\\\":\\\\\\\"aliased-secret-name\\\\\\";
        expect(stringTemplate).toContain(expectedSubstring);
    });

    describe("Pod Identity", () => {
        let loadSpy: jest.SpyInstance;
        beforeEach(() => {
            // SecretsStoreAddOn fetches the ASCP installer manifest at synth; stub it.
            loadSpy = jest.spyOn(yamlUtils, 'loadExternalYaml').mockReturnValue(
                [{ apiVersion: "v1", kind: "ServiceAccount", metadata: { name: "csi-secrets-store-provider-aws", namespace: "kube-system" } }] as any);
        });
        afterEach(() => loadSpy.mockRestore());

        const agent = () => new blueprints.EksPodIdentityAgentAddOn("v1.3.0-eksbuild.1");
        const synth = async (id: string, addOns: ClusterAddOn[] = [new SecretsStoreAddOn(), new PodIdentitySecretAddon(), agent()]) => {
            const app = new cdk.App();
            const stack = await new blueprints.EksBlueprint(app, { id, version: "auto", addOns }).waitForAsyncTasks();
            return Template.fromStack(stack);
        };
        const manifestsOf = (template: Template) => Object.values(template.findResources("Custom::AWSCDK-EKS-KubernetesResource"))
            .map((r: any) => JSON.stringify(r.Properties.Manifest).replace(/\\/g, ""));

        test("syncSecretsManagerSecrets builds a Pod Identity SecretProviderClass and grants the roles", async () => {
            const template = await synth('PodIdentitySecretStack');

            const manifests = Object.values(template.findResources("Custom::AWSCDK-EKS-KubernetesResource"))
                .map((r: any) => JSON.stringify(r.Properties.Manifest).replace(/\\/g, ""));
            const spc = manifests.find(m => m.includes('"kind":"SecretProviderClass"'))!;
            expect(spc).toContain('"namespace":"acme"');
            expect(spc).toContain('"usePodIdentity":"true"');
            expect(spc).toContain('"objectAlias":"acme-api-key"');
            expect(spc).toContain('{"path":"password","objectAlias":"acme-db-password"}');
            expect(spc).toContain('"secretName":"acme-db","type":"Opaque"');
            expect(spc).toContain('{"objectName":"acme-db-username","key":"username"}');

            template.hasResourceProperties("AWS::IAM::Policy", {
                PolicyDocument: Match.objectLike({
                    Statement: Match.arrayWith([Match.objectLike({
                        Action: ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"],
                    })]),
                }),
                Roles: [{ Ref: Match.stringLikeRegexp("podrole") }],
            });
        });

        test("SecretsStoreAddOn requests tokens for IRSA and Pod Identity and installs ASCP 3.2.0", async () => {
            const template = await synth('SecretsStoreDefaultsStack');

            template.hasResourceProperties("Custom::AWSCDK-EKS-HelmChart", {
                Chart: "secrets-store-csi-driver",
                Version: "1.6.2",
                Values: Match.serializedJson(Match.objectLike({
                    tokenRequests: [{ audience: "sts.amazonaws.com" }, { audience: "pods.eks.amazonaws.com" }],
                })),
            });
            expect(loadSpy).toHaveBeenCalledWith(
                "https://raw.githubusercontent.com/aws/secrets-store-csi-driver-provider-aws/3.2.0/deployment/aws-provider-installer.yaml");
        });

        test("a Pod Identity ServiceAccount gets a usePodIdentity SecretProviderClass", async () => {
            const template = await synth('PodIdentitySaSecretStack', [new SecretsStoreAddOn(), new PodIdentityServiceAccountSecretAddon(), agent()]);
            const spc = manifestsOf(template).find(m => m.includes('"name":"acme-pi-sa-secrets"'))!;
            expect(spc).toContain('"usePodIdentity":"true"');
            expect(spc).toContain('"namespace":"acme"');
        });

        test("an IRSA ServiceAccount does not set usePodIdentity", async () => {
            const template = await synth('IrsaSaSecretStack', [new SecretsStoreAddOn(), new TestSecretAddon()]);
            const spc = manifestsOf(template).find(m => m.includes('"name":"acme-aws-secrets"'))!;
            expect(spc).not.toContain("usePodIdentity");
        });

        test("Pod Identity requires the EKS Pod Identity Agent", async () => {
            await expect(synth('PodIdentityNoAgentStack', [new SecretsStoreAddOn(), new PodIdentitySecretAddon()]))
                .rejects.toThrow(/requires EksPodIdentityAgentAddOn/);
            // Agent listed after the add-on that creates the SecretProviderClass: still found.
            await synth('PodIdentityAgentLastStack', [new SecretsStoreAddOn(), new PodIdentitySecretAddon(), agent()]);
        });

        test("user tokenRequests are not duplicated", async () => {
            const template = await synth('SecretsStoreTokenRequestsStack', [new SecretsStoreAddOn({
                values: { tokenRequests: [{ audience: "sts.amazonaws.com", expirationSeconds: 3600 }, { audience: "pods.eks.amazonaws.com" }] },
            })]);
            template.hasResourceProperties("Custom::AWSCDK-EKS-HelmChart", {
                Chart: "secrets-store-csi-driver",
                Values: Match.serializedJson(Match.objectLike({
                    tokenRequests: [{ audience: "sts.amazonaws.com", expirationSeconds: 3600 }, { audience: "pods.eks.amazonaws.com" }],
                })),
            });
        });

        test("the driver chart rolls after the ASCP DaemonSet", async () => {
            const template = await synth('SecretsStoreOrderStack', [new SecretsStoreAddOn()]);
            const chart = Object.values(template.findResources("Custom::AWSCDK-EKS-HelmChart", { Properties: { Chart: "secrets-store-csi-driver" } }))[0] as any;
            expect(chart.DependsOn).toEqual(expect.arrayContaining([expect.stringMatching(/SecretsStoreCsiDriverProviderAws/)]));
        });
    });
});
