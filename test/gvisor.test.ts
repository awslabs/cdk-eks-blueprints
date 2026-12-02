import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as blueprints from '../lib';
import { userLog } from '../lib/utils/log-utils';

const baseBuilder = () =>
    blueprints.EksBlueprint.builder().account("123456789012").region("us-west-1").version("auto");

describe('Unit tests for gVisor addon', () => {

    let warnSpy: jest.SpyInstance;

    beforeEach(() => {
        warnSpy = jest.spyOn(userLog, 'warn').mockImplementation(() => undefined as any);
    });

    afterEach(() => {
        warnSpy.mockRestore();
    });

    test("Creates the gvisor RuntimeClass and the node-installer DaemonSet", () => {
        const app = new cdk.App();

        const stack = baseBuilder()
            .addOns(new blueprints.GvisorAddOn())
            .build(app, 'gvisor-default');

        const resources = Template.fromStack(stack).findResources("Custom::AWSCDK-EKS-KubernetesResource");
        const manifests = Object.values(resources)
            .map((r: any) => JSON.stringify(r.Properties?.Manifest ?? ""));
        // RuntimeClass with handler runsc and the installer DaemonSet are both present.
        expect(manifests.some(m => m.includes("RuntimeClass") && m.includes("runsc"))).toBe(true);
        expect(manifests.some(m => m.includes("gvisor-installer"))).toBe(true);
    });

    test("Installer pins a release, verifies SHA-512 and handles containerd config v3", () => {
        const app = new cdk.App();

        const stack = baseBuilder()
            .addOns(new blueprints.GvisorAddOn())
            .build(app, 'gvisor-script');

        const resources = Template.fromStack(stack).findResources("Custom::AWSCDK-EKS-KubernetesResource");
        const ds = Object.values(resources)
            .map((r: any) => JSON.stringify(r.Properties?.Manifest ?? ""))
            .find(m => m.includes("gvisor-installer"))!;
        expect(ds).toContain("20261123.2");
        expect(ds).not.toContain("release/latest");
        expect(ds).toContain("sha512sum -c");
        expect(ds).toContain("io.containerd.cri.v1.runtime");
        expect(ds).toContain("io.containerd.grpc.v1.cri");
        // Privileged work runs in an init container; the long-running container is unprivileged.
        expect(ds).toContain("initContainers");
        expect(ds).toContain("automountServiceAccountToken");
        expect(ds).toContain("runAsNonRoot");
    });

    test("Warns about the AL2023-only / Bottlerocket-incompatible node requirement", () => {
        const app = new cdk.App();

        baseBuilder()
            .addOns(new blueprints.GvisorAddOn())
            .build(app, 'gvisor-warn');

        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("Bottlerocket"));
    });
});
