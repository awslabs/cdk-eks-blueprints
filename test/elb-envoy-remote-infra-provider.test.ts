import * as cdk from 'aws-cdk-lib';
import { KubernetesVersion } from 'aws-cdk-lib/aws-eks';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as blueprints from '../lib';
import * as yamlUtils from '../lib/utils/yaml-utils';

const baseBuilder = () => blueprints.EksBlueprint.builder()
    .account("123456789012").region("us-west-2").version(KubernetesVersion.V1_34);

const helmChart = (template: Template, chart: string) => {
    const charts = template.findResources("Custom::AWSCDK-EKS-HelmChart", { Properties: { Chart: chart } });
    const found = Object.values(charts);
    expect(found).toHaveLength(1);
    return found[0] as any;
};

// Values are an Fn::Join of escaped JSON; strip the escaping for substring checks.
const valuesOf = (chart: any) => JSON.stringify(chart.Properties.Values).replace(/\\/g, "");

describe('ElbEnvoyRemoteInfraProviderAddOn', () => {

    // GatewayApiCrdsAddOn and the Envoy Gateway CRDs are fetched at synth; stub both by URL.
    const egCrd = (name: string, description = "docs") => ({
        apiVersion: "apiextensions.k8s.io/v1", kind: "CustomResourceDefinition",
        metadata: { name: `${name}.gateway.envoyproxy.io` },
        spec: { group: "gateway.envoyproxy.io", versions: [{ name: "v1alpha1", schema: { openAPIV3Schema: { description, type: "object" } } }] },
    });
    let egCrds: any[];
    let loadSpy: jest.SpyInstance;
    beforeEach(() => {
        egCrds = [egCrd("envoyproxies"), egCrd("backendtrafficpolicies")];
        loadSpy = jest.spyOn(yamlUtils, 'loadExternalYaml').mockImplementation((url: string) => (url.includes("envoyproxy/gateway")
            ? egCrds
            : [{ apiVersion: "apiextensions.k8s.io/v1", kind: "CustomResourceDefinition", metadata: { name: "gateways.gateway.networking.k8s.io" } }]) as any);
    });
    afterEach(() => loadSpy.mockRestore());

    const build = (id: string, addOn = new blueprints.ElbEnvoyRemoteInfraProviderAddOn()) =>
        baseBuilder()
            .addOns(new blueprints.EksPodIdentityAgentAddOn("v1.3.0-eksbuild.1"), new blueprints.GatewayApiCrdsAddOn(), addOn)
            .build(new cdk.App(), id);

    test("installs the provider chart and Envoy Gateway in remote-infrastructure mode", () => {
        const template = Template.fromStack(build('elb-envoy-default'));

        const provider = helmChart(template, "elb-envoy-remote-infra-provider-chart");
        expect(provider.Properties.Repository).toBe("oci://public.ecr.aws/aws-elb-proxy/elb-envoy-remote-infra-provider-chart");
        expect(provider.Properties.Version).toBe("1.0.1");

        const eg = helmChart(template, "gateway-helm");
        expect(eg.Properties.Version).toBe("v1.10.0");
        expect(eg.Properties.Namespace).toBe("envoy-gateway-system");
        expect(eg.DependsOn).toEqual(expect.arrayContaining([expect.stringMatching(/elbenvoyremoteinfraprovider/i)]));

        const values = valuesOf(eg);
        expect(values).toContain('"leaderElection":{"disable":true}');
        expect(values).toContain('"infrastructure":{"type":"Remote"');
        expect(values).toContain('"path":"/var/run/elb-envoy-remote-infra-provider/server.sock"');
        expect(values).toContain('"restartPolicy":"Always"');
        expect(values).toContain('elb-envoy-remote-infra-provider:v1.0.1');
        expect(values).toContain('--aws-region=us-west-2');
        expect(values).toContain('--cluster-name=');
        expect(values).toContain('--aws-vpc-id=');
    });

    test("grants the controller policy to Envoy Gateway's service account via Pod Identity", () => {
        const template = Template.fromStack(build('elb-envoy-iam'));

        template.hasResourceProperties("AWS::EKS::PodIdentityAssociation", {
            Namespace: "envoy-gateway-system",
            ServiceAccount: "envoy-gateway",
        });
        template.hasResourceProperties("AWS::IAM::ManagedPolicy", {
            PolicyDocument: Match.objectLike({
                Statement: Match.arrayWith([
                    Match.objectLike({ Sid: "ELBProxyCreate", Action: "elasticloadbalancing:CreateProxy" }),
                    Match.objectLike({
                        Sid: "ELBProxyInstance",
                        Condition: { Null: { "aws:ResourceTag/gateway.elbproxy.aws/managed-by": "false" } },
                    }),
                ]),
            }),
        });
        // The node-SG condition key embeds the cluster name token, so it goes through CfnJson.
        expect(Object.keys(template.findResources("Custom::AWSCDKCfnJson")).length).toBeGreaterThan(0);
    });

    test("passes default tags and extra args to the sidecar", () => {
        const template = Template.fromStack(build('elb-envoy-args', new blueprints.ElbEnvoyRemoteInfraProviderAddOn({
            defaultTags: { team: "a", env: "b" },
            sidecarExtraArgs: ["--log-level=debug"],
        })));

        const values = valuesOf(helmChart(template, "gateway-helm"));
        expect(values).toContain('--default-tags=team=a,env=b');
        expect(values).toContain('--log-level=debug');
    });

    test("applies Envoy Gateway's own CRDs as stripped, retained manifests in a nested stack", () => {
        const stack = build('elb-envoy-crds');
        const template = Template.fromStack(stack);
        expect(template.findResources("Custom::AWSCDK-EKS-HelmChart", { Properties: { Chart: "gateway-crds-helm" } })).toEqual({});
        expect(helmChart(template, "gateway-helm").Properties.SkipCrds).toBe(true);
        expect(loadSpy).toHaveBeenCalledWith("https://github.com/envoyproxy/gateway/releases/download/v1.10.0/envoy-gateway-crds.yaml");

        const nested = stack.node.findAll().find(c => c instanceof cdk.NestedStack && c.node.id === "envoy-gateway-crds") as cdk.NestedStack;
        const crds = Object.values(Template.fromStack(nested).findResources("Custom::AWSCDK-EKS-KubernetesResource")) as any[];
        expect(crds).toHaveLength(2);
        for (const crd of crds) {
            expect(crd.DeletionPolicy).toBe("Retain");
            expect(crd.Properties.Overwrite).toBe(true);
            const manifest = JSON.stringify(crd.Properties.Manifest);
            expect(manifest).toContain("gateway.envoyproxy.io");
            expect(manifest).not.toContain("docs");
        }
    });

    test("skips non-Envoy Gateway documents in the CRD bundle", () => {
        egCrds.push({ apiVersion: "apiextensions.k8s.io/v1", kind: "CustomResourceDefinition",
            metadata: { name: "httproutes.gateway.networking.k8s.io" }, spec: { group: "gateway.networking.k8s.io", versions: [] } });
        egCrds.push({ apiVersion: "v1", kind: "Namespace", metadata: { name: "x" } });
        const stack = build('elb-envoy-crds-filter');
        const nested = stack.node.findAll().find(c => c instanceof cdk.NestedStack && c.node.id === "envoy-gateway-crds") as cdk.NestedStack;
        expect(Object.keys(Template.fromStack(nested).findResources("Custom::AWSCDK-EKS-KubernetesResource"))).toHaveLength(2);
    });

    test("fails synth when a CRD is too large to apply", () => {
        egCrds = [egCrd("envoyproxies", "x".repeat(300000))];
        egCrds[0].spec.versions[0].schema.openAPIV3Schema.properties = { big: { type: "string", default: "y".repeat(300000) } };
        expect(() => build('elb-envoy-crds-big')).toThrow(/envoyproxies.gateway.envoyproxy.io is \d+ bytes/);
    });

    test("fails synth when the bundle has no Envoy Gateway CRDs", () => {
        egCrds = [];
        expect(() => build('elb-envoy-crds-empty')).toThrow(/no gateway.envoyproxy.io CRDs/);
    });

    test("requires GatewayApiCrdsAddOn", () => {
        expect(() => baseBuilder()
            .addOns(new blueprints.EksPodIdentityAgentAddOn("v1.3.0-eksbuild.1"), new blueprints.ElbEnvoyRemoteInfraProviderAddOn())
            .build(new cdk.App(), 'elb-envoy-no-crds')
        ).toThrow(/Missing a dependency for GatewayApiCrdsAddOn/);
    });

    test("requires the EKS Pod Identity Agent", () => {
        expect(() => baseBuilder()
            .addOns(new blueprints.GatewayApiCrdsAddOn(), new blueprints.ElbEnvoyRemoteInfraProviderAddOn())
            .build(new cdk.App(), 'elb-envoy-no-pia')
        ).toThrow(/Missing a dependency for EksPodIdentityAgentAddOn/);
    });
});
