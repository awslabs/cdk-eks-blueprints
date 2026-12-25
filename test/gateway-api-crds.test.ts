import * as cdk from 'aws-cdk-lib';
import { KubernetesVersion } from 'aws-cdk-lib/aws-eks';
import { Template } from 'aws-cdk-lib/assertions';
import * as blueprints from '../lib';
import * as yamlUtils from '../lib/utils/yaml-utils';
import { userLog } from '../lib/utils/log-utils';

const CRD = {
    apiVersion: "apiextensions.k8s.io/v1",
    kind: "CustomResourceDefinition",
    metadata: {
        name: "httproutes.gateway.networking.k8s.io",
        annotations: { "gateway.networking.k8s.io/bundle-version": "v1.6.1" },
    },
    spec: {
        group: "gateway.networking.k8s.io",
        versions: [{
            name: "v1",
            schema: {
                openAPIV3Schema: {
                    description: "HTTPRoute provides a way to route HTTP requests.",
                    type: "object",
                    properties: {
                        spec: {
                            description: "Spec defines the desired state of HTTPRoute.",
                            type: "object",
                            // A field literally named "description" must survive.
                            properties: {
                                description: { description: "Free-form text.", type: "string", maxLength: 64 },
                                rules: {
                                    description: "Rules are a list of HTTP matchers.",
                                    type: "array",
                                    items: {
                                        description: "HTTPRouteRule defines semantics.",
                                        type: "object",
                                        // Literal defaults are data, not schema.
                                        default: { description: "literal default" },
                                    },
                                },
                            },
                            "x-kubernetes-validations": [{ message: "keep me", rule: "self.rules.size() <= 16" }],
                        },
                    },
                },
            },
        }],
    },
};

const POLICY = {
    apiVersion: "admissionregistration.k8s.io/v1",
    kind: "ValidatingAdmissionPolicy",
    metadata: { name: "safe-upgrades.gateway.networking.k8s.io" },
    spec: { failurePolicy: "Fail" },
};
const BINDING = {
    apiVersion: "admissionregistration.k8s.io/v1",
    kind: "ValidatingAdmissionPolicyBinding",
    metadata: { name: "safe-upgrades.gateway.networking.k8s.io" },
    spec: { policyName: "safe-upgrades.gateway.networking.k8s.io" },
};

const manifests = (props?: blueprints.GatewayApiCrdsAddOnProps): Record<string, any>[] => {
    const stack = blueprints.EksBlueprint.builder()
        .account("123456789012").region("us-west-2").version(KubernetesVersion.V1_34)
        .addOns(new blueprints.GatewayApiCrdsAddOn(props))
        .build(new cdk.App(), 'gateway-api-crds');
    return Object.values(Template.fromStack(stack).findResources("Custom::AWSCDK-EKS-KubernetesResource"))
        .map((r: any) => JSON.parse(flatten(r.Properties.Manifest)))
        .flat();
};

// Manifest is a JSON string, or an Fn::Join of string parts and tokens; tokens never sit
// inside the fixtures, so dropping them yields the original JSON.
const flatten = (value: any): string => typeof value === "string"
    ? value
    : value["Fn::Join"][1].map((p: any) => typeof p === "string" ? p : "").join(value["Fn::Join"][0]);

const crdOf = (docs: Record<string, any>[]) => docs.find(d => d.kind === "CustomResourceDefinition")!;

describe('GatewayApiCrdsAddOn', () => {

    let loadSpy: jest.SpyInstance;
    beforeEach(() => {
        loadSpy = jest.spyOn(yamlUtils, 'loadExternalYaml')
            .mockImplementation(() => JSON.parse(JSON.stringify([CRD, POLICY, BINDING])));
    });
    afterEach(() => loadSpy.mockRestore());

    test("defaults to the Gateway API v1.6.1 standard channel", () => {
        manifests();
        expect(loadSpy).toHaveBeenCalledWith(
            "https://github.com/kubernetes-sigs/gateway-api/releases/download/v1.6.1/standard-install.yaml");
    });

    test("strips schema descriptions but keeps validation", () => {
        const schema = crdOf(manifests()).spec.versions[0].schema.openAPIV3Schema;
        const spec = schema.properties.spec;

        expect(schema.description).toBeUndefined();
        expect(spec.description).toBeUndefined();
        expect(spec.properties.rules.description).toBeUndefined();
        expect(spec.properties.rules.items.description).toBeUndefined();
        expect(spec["x-kubernetes-validations"]).toEqual([{ message: "keep me", rule: "self.rules.size() <= 16" }]);
        expect(spec.properties.rules.items.type).toBe("object");
    });

    test("keeps a field named `description` and literal defaults", () => {
        const spec = crdOf(manifests()).spec.versions[0].schema.openAPIV3Schema.properties.spec;

        expect(spec.properties.description).toEqual({ type: "string", maxLength: 64 });
        expect(spec.properties.rules.items.default).toEqual({ description: "literal default" });
    });

    test("leaves metadata and non-CRD manifests untouched", () => {
        const docs = manifests();
        expect(crdOf(docs).metadata.annotations).toEqual({ "gateway.networking.k8s.io/bundle-version": "v1.6.1" });
        // CDK adds its own prune label; everything else is passed through as-is.
        for (const expected of [POLICY, BINDING]) {
            const doc = docs.find(d => d.kind === expected.kind)!;
            expect(doc.spec).toEqual(expected.spec);
            expect(doc.metadata.name).toBe(expected.metadata.name);
        }
    });

    test("stripSchemaDescriptions: false keeps the full schema", () => {
        const schema = crdOf(manifests({ stripSchemaDescriptions: false })).spec.versions[0].schema.openAPIV3Schema;
        expect(schema).toEqual(CRD.spec.versions[0].schema.openAPIV3Schema);
    });

    test("CRD construct IDs are unchanged; other kinds include the kind", () => {
        const stack = blueprints.EksBlueprint.builder()
            .account("123456789012").region("us-west-2").version(KubernetesVersion.V1_34)
            .addOns(new blueprints.GatewayApiCrdsAddOn())
            .build(new cdk.App(), 'gateway-api-crds-ids');
        const ids = Object.keys(Template.fromStack(stack).findResources("Custom::AWSCDK-EKS-KubernetesResource"));
        // 3 Gateway API manifests + the aws-auth ConfigMap CDK always adds.
        expect(ids.filter(id => /siggatewayapi/i.test(id))).toHaveLength(3);
        expect(ids.some(id => /manifestsiggatewayapihttproutes/i.test(id))).toBe(true);
        expect(ids.some(id => /validatingadmissionpolicybinding/i.test(id))).toBe(true);
    });

    test("manifests use overwrite so existing CRDs are adopted", () => {
        const stack = blueprints.EksBlueprint.builder()
            .account("123456789012").region("us-west-2").version(KubernetesVersion.V1_34)
            .addOns(new blueprints.GatewayApiCrdsAddOn())
            .build(new cdk.App(), 'gateway-api-crds-overwrite');
        const resources = Template.fromStack(stack).findResources("Custom::AWSCDK-EKS-KubernetesResource");
        const gatewayApi = Object.entries(resources).filter(([id]) => /siggatewayapi/i.test(id));
        expect(gatewayApi).toHaveLength(3);
        gatewayApi.forEach(([, r]: [string, any]) => expect(r.Properties.Overwrite).toBe(true));
    });

    test("warns on Kubernetes older than 1.31", () => {
        const warnSpy = jest.spyOn(userLog, 'warn').mockImplementation(() => undefined as any);
        blueprints.EksBlueprint.builder()
            .account("123456789012").region("us-west-2").version(KubernetesVersion.V1_30)
            .addOns(new blueprints.GatewayApiCrdsAddOn())
            .build(new cdk.App(), 'gateway-api-crds-old-k8s');
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("need Kubernetes 1.31 or later"));
        warnSpy.mockRestore();
    });

    test("retains the Gateway API manifests by default (no kubectl delete on rollback or removal)", () => {
        const stack = blueprints.EksBlueprint.builder()
            .account("123456789012").region("us-west-2").version(KubernetesVersion.V1_34)
            .addOns(new blueprints.GatewayApiCrdsAddOn())
            .build(new cdk.App(), 'gateway-api-crds-retain');
        const resources = Object.entries(Template.fromStack(stack).findResources("Custom::AWSCDK-EKS-KubernetesResource"))
            .filter(([id]) => /siggatewayapi/i.test(id));
        expect(resources).toHaveLength(3);
        resources.forEach(([, r]: [string, any]) => {
            expect(r.DeletionPolicy).toBe("Retain");
            expect(r.UpdateReplacePolicy).toBe("Retain");
        });
    });

    test("removalPolicy DESTROY restores deletion", () => {
        const stack = blueprints.EksBlueprint.builder()
            .account("123456789012").region("us-west-2").version(KubernetesVersion.V1_34)
            .addOns(new blueprints.GatewayApiCrdsAddOn({ removalPolicy: cdk.RemovalPolicy.DESTROY }))
            .build(new cdk.App(), 'gateway-api-crds-destroy');
        const resources = Object.entries(Template.fromStack(stack).findResources("Custom::AWSCDK-EKS-KubernetesResource"))
            .filter(([id]) => /siggatewayapi/i.test(id));
        resources.forEach(([, r]: [string, any]) => expect(r.DeletionPolicy).toBe("Delete"));
    });

    describe("manifest size limit", () => {
        // A CRD whose schema descriptions alone push it over the 256 KiB annotation limit.
        const bigCrd = () => {
            const crd = JSON.parse(JSON.stringify(CRD));
            crd.spec.versions[0].schema.openAPIV3Schema.description = "x".repeat(300 * 1024);
            return crd;
        };
        const synth = (id: string, props?: blueprints.GatewayApiCrdsAddOnProps) => blueprints.EksBlueprint.builder()
            .account("123456789012").region("us-west-2").version(KubernetesVersion.V1_34)
            .addOns(new blueprints.GatewayApiCrdsAddOn(props))
            .build(new cdk.App(), id);

        test("fails at synth when stripSchemaDescriptions is off and a manifest is too large to apply", () => {
            loadSpy.mockImplementation(() => [bigCrd()]);
            expect(() => synth('gateway-api-crds-too-big', { stripSchemaDescriptions: false }))
                .toThrow(/httproutes.gateway.networking.k8s.io is \d+ bytes as JSON, over the 262144-byte limit.*Leave stripSchemaDescriptions on/);
        });

        test("the same bundle synthesizes with descriptions stripped", () => {
            loadSpy.mockImplementation(() => [bigCrd()]);
            expect(() => synth('gateway-api-crds-big-stripped')).not.toThrow();
        });
    });

    test("does not warn about Kubernetes 1.31 when a release is pinned", () => {
        const warnSpy = jest.spyOn(userLog, 'warn').mockImplementation(() => undefined as any);
        blueprints.EksBlueprint.builder()
            .account("123456789012").region("us-west-2").version(KubernetesVersion.V1_30)
            .addOns(new blueprints.GatewayApiCrdsAddOn({
                gatewayApiCrdsUrl: "https://github.com/kubernetes-sigs/gateway-api/releases/download/v1.3.0/standard-install.yaml",
            }))
            .build(new cdk.App(), 'gateway-api-crds-pinned-old-k8s');
        expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("need Kubernetes 1.31 or later"));
        warnSpy.mockRestore();
    });
});
