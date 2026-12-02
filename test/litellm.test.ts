import * as cdk from 'aws-cdk-lib';
import { KubernetesVersion } from 'aws-cdk-lib/aws-eks';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as blueprints from '../lib';
import { LiteLLMLayout } from '../lib';
import * as yamlUtils from '../lib/utils/yaml-utils';

const DB: blueprints.LiteLLMDatabaseProps = {
    host: "litellm.cluster-abc.us-west-2.rds.amazonaws.com",
    dbname: "litellm",
    credentialsSecretName: "prod/litellm/db",
};

const prerequisites = () => [new blueprints.SecretsStoreAddOn(), new blueprints.EksPodIdentityAgentAddOn()];

const build = async (id: string, props: blueprints.LiteLLMAddOnProps,
    extra: blueprints.ClusterAddOn[] = prerequisites()) => Template.fromStack(
    await blueprints.EksBlueprint.builder()
        .account("123456789012").region("us-west-2").version(KubernetesVersion.V1_34)
        .addOns(...extra, new blueprints.LiteLLMAddOn(props))
        .buildAsync(new cdk.App(), id));

const chartValues = (values: object) => Match.objectLike({
    Chart: "litellm",
    Values: Match.serializedJson(Match.objectLike(values)),
});

const manifests = (template: Template) => Object.values(template.findResources("Custom::AWSCDK-EKS-KubernetesResource"))
    .map((r: any) => JSON.stringify(r.Properties.Manifest).replace(/\\/g, ""));

const MOUNT = { name: "litellm-secrets", mountPath: "/mnt/secrets-store/litellm-secrets" };

describe('LiteLLMAddOn', () => {

    // SecretsStoreAddOn fetches the ASCP installer manifest at synth; stub it.
    let loadSpy: jest.SpyInstance;
    beforeEach(() => {
        loadSpy = jest.spyOn(yamlUtils, 'loadExternalYaml').mockReturnValue(
            [{ apiVersion: "v1", kind: "ServiceAccount", metadata: { name: "csi-secrets-store-provider-aws", namespace: "kube-system" } }] as any);
    });
    afterEach(() => loadSpy.mockRestore());

    test("deploys the current litellm OCI chart", async () => {
        (await build('litellm-default', { database: DB })).hasResource("Custom::AWSCDK-EKS-HelmChart", {
            Properties: Match.objectLike({
                Chart: "litellm",
                Repository: "oci://ghcr.io/berriai/litellm/chart/litellm",
                Version: "1.112.0",
                Release: "litellm",
                Namespace: "litellm",
            }),
        });
    });

    test("requires a database", async () => {
        await expect(build('litellm-no-db', {})).rejects.toThrow(/`database` is required/);
    });

    test("requires the EKS Pod Identity Agent", async () => {
        await expect(build('litellm-no-pia', { database: DB }, [new blueprints.SecretsStoreAddOn()]))
            .rejects.toThrow(/add EksPodIdentityAgentAddOn/);
    });

    test("requires SecretsStoreAddOn", async () => {
        await expect(build('litellm-no-sscsi', { database: DB }, [new blueprints.EksPodIdentityAgentAddOn()]))
            .rejects.toThrow(/SecretsStoreAddOn is required/);
    });

    test("syncs the database credentials from Secrets Manager and mounts them in every DB client", async () => {
        const template = await build('litellm-db-sync', { database: DB });

        template.hasResourceProperties("Custom::AWSCDK-EKS-HelmChart", chartValues({
            monolith: { enabled: false },
            masterKey: { secretName: "", generate: true },
            database: {
                writer: Match.objectLike({
                    host: DB.host,
                    dbname: "litellm",
                    useIAMAuth: false,
                    passwordSecret: { name: "litellm-db-credentials", usernameKey: "username", passwordKey: "password" },
                }),
            },
            serviceAccounts: { gateway: { create: false, name: "litellm-gateway" }, backend: { create: false, name: "litellm-backend" } },
            gateway: Match.objectLike({ volumeMounts: [MOUNT] }),
            backend: Match.objectLike({ volumeMounts: [MOUNT] }),
            migrationJob: Match.objectLike({ serviceAccountName: "litellm-gateway", volumeMounts: [MOUNT] }),
        }));

        const all = manifests(template);
        const spc = all.find(m => m.includes('"kind":"SecretProviderClass"'))!;
        expect(spc).toContain('"usePodIdentity":"true"');
        expect(spc).toContain('"objectName":"prod/litellm/db"');
        expect(spc).toContain('"secretName":"litellm-db-credentials"');
        // Service accounts exist before the chart's pre-install migration hook.
        expect(all.filter(m => m.includes('"kind":"ServiceAccount"') && m.includes('"namespace":"litellm"'))).toHaveLength(2);
        const associations = Object.values(template.findResources("AWS::EKS::PodIdentityAssociation"))
            .map((r: any) => r.Properties.ServiceAccount).sort();
        expect(associations).toEqual(["litellm-backend", "litellm-gateway"]);
    });

    test("masterKeySecretName syncs the master key; monolith binds only the gateway", async () => {
        const template = await build('litellm-master-key', {
            database: DB,
            layout: LiteLLMLayout.MONOLITH,
            masterKeySecretName: "prod/litellm/master-key",
            environmentSecrets: ["provider-keys"],
            proxyConfig: { model_list: [{ model_name: "claude", litellm_params: { model: "bedrock/anthropic.claude" } }] },
            redis: { host: "redis.example.com", passwordSecretName: "litellm-redis" },
        });

        template.hasResourceProperties("Custom::AWSCDK-EKS-HelmChart", chartValues({
            monolith: { enabled: true },
            masterKey: { secretName: "litellm-master-key", secretKey: "master-key", generate: false },
            redis: Match.objectLike({ host: "redis.example.com", passwordSecret: { name: "litellm-redis" } }),
            gateway: Match.objectLike({
                envSecrets: ["provider-keys"],
                config: { proxy_config: { model_list: [{ model_name: "claude", litellm_params: { model: "bedrock/anthropic.claude" } }] } },
            }),
        }));
        const spc = manifests(template).find(m => m.includes('"kind":"SecretProviderClass"'))!;
        expect(spc).toContain('"objectName":"prod/litellm/master-key"');
        expect(spc).toContain('{"objectName":"litellm-master-key","key":"master-key"}');
        expect(Object.keys(template.findResources("AWS::EKS::PodIdentityAssociation"))).toHaveLength(1);
    });

    test("urlKey maps the whole URL from the credentials secret", async () => {
        const template = await build('litellm-url', { database: { credentialsSecretName: "prod/litellm/db", urlKey: "url" } });
        template.hasResourceProperties("Custom::AWSCDK-EKS-HelmChart", chartValues({
            database: { writer: { passwordSecret: { name: "litellm-db-credentials", urlKey: "url" } } },
        }));
    });

    test("rejects a literal master key in raw values", async () => {
        await expect(build('litellm-literal-key', { database: DB, values: { masterKey: { value: "sk-1234" } } }))
            .rejects.toThrow(/literal master key/);
    });

    test("bedrock grants only the gateway role invoke on foundation models and inference profiles", async () => {
        const template = await build('litellm-bedrock', { database: DB, bedrock: true });

        const policies = Object.values(template.findResources("AWS::IAM::Policy")).map((p: any) => JSON.stringify(p));
        const withBedrock = policies.filter(p => p.includes("bedrock:InvokeModel"));
        expect(withBedrock).toHaveLength(1);
        expect(withBedrock[0]).toContain("litellmgatewayrole");
        expect(withBedrock[0]).toContain(":bedrock:*::foundation-model/*");
        expect(withBedrock[0]).toContain(":bedrock:*:123456789012:inference-profile/*");
        template.hasResourceProperties("Custom::AWSCDK-EKS-HelmChart", chartValues({
            gateway: Match.objectLike({ extraEnv: [{ name: "AWS_REGION", value: "us-west-2" }] }),
        }));
    });

    test("RDS IAM auth: rds-db:connect for gateway and backend, no password synced", async () => {
        const template = await build('litellm-rds-iam', {
            database: { ...DB, iamAuth: { dbiResourceId: "cluster-ABCDEF", dbUser: "litellm" } },
        });

        const policies = Object.values(template.findResources("AWS::IAM::Policy")).map((p: any) => JSON.stringify(p));
        expect(policies.filter(p => p.includes("rds-db:connect") && p.includes("dbuser:cluster-ABCDEF/litellm"))).toHaveLength(2);
        template.hasResourceProperties("Custom::AWSCDK-EKS-HelmChart", chartValues({
            database: { writer: Match.objectLike({ useIAMAuth: true }) },
            migrationJob: Match.objectLike({ extraEnv: [{ name: "AWS_REGION", value: "us-west-2" }] }),
        }));
        const spc = manifests(template).find(m => m.includes('"kind":"SecretProviderClass"'))!;
        expect(spc).not.toContain('"objectAlias":"litellm-db-credentials-password"');
    });

    test("iamAuth can't be combined with a password or URL key", async () => {
        await expect(build('litellm-iam-url', {
            database: { credentialsSecretName: "prod/litellm/db", urlKey: "url", iamAuth: { dbiResourceId: "db-1", dbUser: "u" } },
        })).rejects.toThrow(/iamAuth` can't be combined/);
    });
});
