import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as blueprints from '../lib';
import { KServeDeploymentMode } from '../lib';

const baseBuilder = () =>
    blueprints.EksBlueprint.builder().account("123456789012").region("us-west-1").version("auto");

describe('Unit tests for KServe addon', () => {

    test("Installs the CRD chart and the controller chart (Standard mode by default)", () => {
        const app = new cdk.App();

        const stack = baseBuilder()
            .addOns(new blueprints.AwsLoadBalancerControllerAddOn(), new blueprints.CertManagerAddOn(), new blueprints.KServeAddOn())
            .build(app, 'kserve-default');

        const template = Template.fromStack(stack);
        // CRD chart first.
        template.hasResource("Custom::AWSCDK-EKS-HelmChart", {
            Properties: Match.objectLike({
                Chart: "kserve-crd",
                Repository: "oci://ghcr.io/kserve/charts/kserve-crd",
            }),
        });
        // Controller chart with Standard deployment mode.
        template.hasResourceProperties("Custom::AWSCDK-EKS-HelmChart", Match.objectLike({
            Chart: "kserve-resources",
            Values: Match.serializedJson(Match.objectLike({
                kserve: { controller: { deploymentMode: "Standard" } },
            })),
        }));
    });

    test("Installs the default ClusterServingRuntimes chart, and can skip it", () => {
        const app = new cdk.App();

        const stack = baseBuilder()
            .addOns(new blueprints.AwsLoadBalancerControllerAddOn(), new blueprints.CertManagerAddOn(), new blueprints.KServeAddOn())
            .build(app, 'kserve-runtimes');

        const template = Template.fromStack(stack);
        template.hasResourceProperties("Custom::AWSCDK-EKS-HelmChart", Match.objectLike({
            Chart: "kserve-runtime-configs",
            Repository: "oci://ghcr.io/kserve/charts/kserve-runtime-configs",
            Version: "v0.21.0",
            Values: Match.serializedJson(Match.objectLike({
                kserve: { version: "v0.21.0", servingruntime: { enabled: true } },
            })),
        }));
        // Controller waits so the runtimes chart only lands once the webhooks are serving.
        template.hasResourceProperties("Custom::AWSCDK-EKS-HelmChart", Match.objectLike({
            Chart: "kserve-resources",
            Wait: true,
        }));

        const app2 = new cdk.App();
        const stack2 = baseBuilder()
            .addOns(new blueprints.AwsLoadBalancerControllerAddOn(), new blueprints.CertManagerAddOn(),
                new blueprints.KServeAddOn({ installServingRuntimes: false }))
            .build(app2, 'kserve-no-runtimes');
        const charts = Template.fromStack(stack2).findResources("Custom::AWSCDK-EKS-HelmChart");
        expect(Object.values(charts).map((c: any) => c.Properties.Chart)).not.toContain("kserve-runtime-configs");
    });

    test("enableGatewayApi sets the controller value", () => {
        const app = new cdk.App();

        const stack = baseBuilder()
            .addOns(
                new blueprints.AwsLoadBalancerControllerAddOn(),
                new blueprints.CertManagerAddOn(),
                new blueprints.KServeAddOn({ enableGatewayApi: true, deploymentMode: KServeDeploymentMode.STANDARD }))
            .build(app, 'kserve-gwapi');

        Template.fromStack(stack).hasResourceProperties("Custom::AWSCDK-EKS-HelmChart", Match.objectLike({
            Chart: "kserve-resources",
            Values: Match.serializedJson(Match.objectLike({
                kserve: { controller: { gateway: { ingressGateway: { enableGatewayApi: true } } } },
            })),
        }));
    });

    test("Fails without the cert-manager dependency", () => {
        const app = new cdk.App();

        const blueprint = baseBuilder()
            .addOns(new blueprints.KServeAddOn());

        expect(() => {
            blueprint.build(app, 'kserve-missing-certmanager');
        }).toThrow(/Missing a dependency for CertManagerAddOn/);
    });
});
