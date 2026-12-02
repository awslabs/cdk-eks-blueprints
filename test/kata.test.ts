import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as blueprints from '../lib';
import { userLog } from '../lib/utils/log-utils';

const baseBuilder = () =>
    blueprints.EksBlueprint.builder().account("123456789012").region("us-west-1").version("auto");

describe('Unit tests for Kata Containers addon', () => {

    let warnSpy: jest.SpyInstance;

    beforeEach(() => {
        warnSpy = jest.spyOn(userLog, 'warn').mockImplementation(() => undefined as any);
    });

    afterEach(() => {
        warnSpy.mockRestore();
    });

    test("Deploys the kata-deploy OCI chart into kube-system", () => {
        const app = new cdk.App();

        const stack = baseBuilder()
            .addOns(new blueprints.KataAddOn({ nodeSelector: { "node.kubernetes.io/instance-type": "c8i.metal-24xl" } }))
            .build(app, 'kata-default');

        Template.fromStack(stack).hasResource("Custom::AWSCDK-EKS-HelmChart", {
            Properties: Match.objectLike({
                Chart: "kata-deploy",
                Repository: "oci://ghcr.io/kata-containers/kata-deploy-charts/kata-deploy",
                Namespace: "kube-system",
                Version: "4.4.0",
            }),
        });
    });

    test("Pins deploymentMode=daemonset (upstream default is job since 4.3.0)", () => {
        const app = new cdk.App();

        const stack = baseBuilder()
            .addOns(new blueprints.KataAddOn({ nodeSelector: { "node.kubernetes.io/instance-type": "c8i.metal-24xl" } }))
            .build(app, 'kata-daemonset');

        const charts = Template.fromStack(stack).findResources("Custom::AWSCDK-EKS-HelmChart");
        const values = JSON.stringify(Object.values(charts).map((r: any) => r.Properties?.Values));
        expect(values).toContain('deploymentMode');
        expect(values).toContain('daemonset');
    });

    test("Warns when no nodeSelector is provided (KVM node requirement)", () => {
        const app = new cdk.App();

        baseBuilder()
            .addOns(new blueprints.KataAddOn())
            .build(app, 'kata-no-nodeselector');

        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("/dev/kvm"));
    });
});
