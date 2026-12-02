import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as blueprints from '../lib';
import * as yamlUtils from '../lib/utils/yaml-utils';

const baseBuilder = () =>
    blueprints.EksBlueprint.builder().account("123456789012").region("us-west-1").version("auto");

// agent-sandbox installs from released kubectl manifests; stub the network fetch.
const FAKE_MANIFESTS = [
    { apiVersion: "v1", kind: "Namespace", metadata: { name: "agent-sandbox-system" } },
    {
        apiVersion: "apiextensions.k8s.io/v1", kind: "CustomResourceDefinition",
        metadata: { name: "sandboxes.agents.x-k8s.io" },
    },
    {
        apiVersion: "apps/v1", kind: "Deployment",
        metadata: { name: "agent-sandbox-controller", namespace: "agent-sandbox-system" },
    },
];

describe('Unit tests for agent-sandbox addon', () => {

    let loadSpy: jest.SpyInstance;

    beforeEach(() => {
        loadSpy = jest.spyOn(yamlUtils, 'loadExternalYaml').mockReturnValue(FAKE_MANIFESTS as any);
    });

    afterEach(() => {
        loadSpy.mockRestore();
    });

    test("Applies the released manifests (with-extensions asset by default)", () => {
        const app = new cdk.App();

        const stack = baseBuilder()
            .addOns(new blueprints.AgentSandboxAddOn())
            .build(app, 'agent-sandbox-default');

        expect(loadSpy).toHaveBeenCalledWith(
            expect.stringContaining("releases/download/v1.0.12/sandbox-with-extensions.yaml"));

        // Each manifest becomes a KubernetesResource.
        const resources = Template.fromStack(stack).findResources("Custom::AWSCDK-EKS-KubernetesResource");
        expect(Object.keys(resources).length).toBeGreaterThanOrEqual(FAKE_MANIFESTS.length);

        // Namespaced objects wait for the Namespace (CloudFormation would otherwise create them in parallel).
        const entries = Object.values(resources) as any[];
        const nsResource = Object.entries(resources)
            .find(([, r]: [string, any]) => JSON.stringify(r.Properties?.Manifest ?? "").includes('\\"kind\\":\\"Namespace\\"'));
        expect(nsResource).toBeDefined();
        const deployment = entries
            .find(r => JSON.stringify(r.Properties?.Manifest ?? "").includes('\\"kind\\":\\"Deployment\\"'));
        expect(deployment.DependsOn).toEqual(expect.arrayContaining([nsResource![0]]));
    });

    test("withExtensions=false selects the core-only asset", () => {
        const app = new cdk.App();

        baseBuilder()
            .addOns(new blueprints.AgentSandboxAddOn({ withExtensions: false }))
            .build(app, 'agent-sandbox-core');

        expect(loadSpy).toHaveBeenCalledWith(
            expect.stringContaining("releases/download/v1.0.12/sandbox.yaml"));
    });

});
