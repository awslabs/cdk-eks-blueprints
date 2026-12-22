import * as cdk from 'aws-cdk-lib';
import { KubernetesVersion } from 'aws-cdk-lib/aws-eks';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as blueprints from '../lib';
import * as yamlUtils from '../lib/utils/yaml-utils';

describe('AwsGatewayApiControllerAddOn', () => {

    // GatewayApiCrdsAddOn fetches the release YAML at synth; stub it.
    let loadSpy: jest.SpyInstance;
    beforeEach(() => {
        loadSpy = jest.spyOn(yamlUtils, 'loadExternalYaml').mockReturnValue([{
            apiVersion: "apiextensions.k8s.io/v1", kind: "CustomResourceDefinition",
            metadata: { name: "tlsroutes.gateway.networking.k8s.io" },
        }] as any);
    });
    afterEach(() => loadSpy.mockRestore());

    const build = (id: string, props?: blueprints.AwsGatewayApiControllerAddOnProps) => Template.fromStack(
        blueprints.EksBlueprint.builder()
            .account("123456789012").region("us-west-2").version(KubernetesVersion.V1_34)
            .addOns(new blueprints.GatewayApiCrdsAddOn(), new blueprints.AwsGatewayApiControllerAddOn(props))
            .build(new cdk.App(), id));

    test("installs controller v2.3.0", () => {
        build('lattice-default').hasResourceProperties("Custom::AWSCDK-EKS-HelmChart", {
            Chart: "aws-gateway-controller-chart",
            Version: "v2.3.0",
        });
    });

    test("logLevel maps to the chart's log.level", () => {
        build('lattice-log', { logLevel: 'debug' }).hasResourceProperties("Custom::AWSCDK-EKS-HelmChart", {
            Chart: "aws-gateway-controller-chart",
            Values: Match.serializedJson(Match.objectLike({ log: { level: "debug" } })),
        });
    });

    test("creates the GatewayClass at gateway.networking.k8s.io/v1", () => {
        const resources = build('lattice-gwclass').findResources("Custom::AWSCDK-EKS-KubernetesResource");
        const manifests = Object.values(resources)
            .map((r: any) => JSON.stringify(r.Properties.Manifest).replace(/\\/g, ""));
        const gatewayClass = manifests.find(m => m.includes('"name":"amazon-vpc-lattice"'));
        expect(gatewayClass).toContain('"apiVersion":"gateway.networking.k8s.io/v1"');
    });

    test("IAM policy matches upstream v2.3.0 recommended actions", () => {
        build('lattice-iam').hasResourceProperties("AWS::IAM::Policy", {
            PolicyDocument: Match.objectLike({
                Statement: Match.arrayWith([
                    Match.objectLike({
                        Action: Match.arrayWith(["vpc-lattice:*", "tag:TagResources", "tag:UntagResources", "acm:ListCertificates"]),
                    }),
                ]),
            }),
        });
    });
});
