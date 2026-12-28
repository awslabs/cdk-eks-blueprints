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

    // GatewayApiCrdsAddOn fetches the release YAML at synth; stub it.
    let loadSpy: jest.SpyInstance;
    beforeEach(() => {
        loadSpy = jest.spyOn(yamlUtils, 'loadExternalYaml').mockReturnValue([{
            apiVersion: "apiextensions.k8s.io/v1", kind: "CustomResourceDefinition",
            metadata: { name: "gateways.gateway.networking.k8s.io" },
        }] as any);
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

    test("installs only Envoy Gateway's own CRDs and skips the bundled Gateway API CRDs", () => {
        const template = Template.fromStack(build('elb-envoy-crds'));

        const crds = helmChart(template, "gateway-crds-helm");
        expect(valuesOf(crds)).toContain('"crds":{"gatewayAPI":{"enabled":false},"envoyGateway":{"enabled":true}}');
        expect(helmChart(template, "gateway-helm").Properties.SkipCrds).toBe(true);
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
