import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { KubernetesVersion } from 'aws-cdk-lib/aws-eks';
import { BlockDeviceMapping, EksBlueprint, KarpenterAddOn, KarpenterV1AddOn } from '../lib';

test.each(['v1beta1', 'v1'])('Karpenter %s renders EBS encryption keys as kmsKeyID', async apiVersion => {
    const blockDeviceMappings: BlockDeviceMapping[] = [
        { deviceName: '/dev/xvda', ebs: { encrypted: true, kmsKeyId: 'alias/legacy' } },
        { deviceName: '/dev/xvdb', ebs: { encrypted: true, kmsKeyID: 'alias/current' } },
        { deviceName: '/dev/xvdc', ebs: { encrypted: true, kmsKeyId: 'alias/old', kmsKeyID: 'alias/new' } },
    ];
    const props = {
        nodePoolSpec: { requirements: [] },
        ec2NodeClassSpec: {
            amiFamily: 'AL2023' as const,
            amiSelectorTerms: [{ id: 'ami-0123456789abcdef0' }],
            subnetSelectorTerms: [{ tags: { Name: 'workers' } }],
            securityGroupSelectorTerms: [{ tags: { Name: 'workers' } }],
            instanceProfile: 'worker-profile',
            blockDeviceMappings,
        },
    };
    const addOn = apiVersion === 'v1'
        ? new KarpenterV1AddOn(props)
        : new KarpenterAddOn({ ...props, version: '0.34.1' });
    const stack = await EksBlueprint.builder()
        .account('123456789012').region('us-east-1').version(KubernetesVersion.V1_35)
        .addOns(addOn)
        .buildAsync(new App(), 'karpenter');

    Template.fromStack(stack).hasResourceProperties('Custom::AWSCDK-EKS-KubernetesResource', {
        Manifest: Match.serializedJson([Match.objectLike({
            apiVersion: `karpenter.k8s.aws/${apiVersion}`,
            kind: 'EC2NodeClass',
            spec: {
                blockDeviceMappings: Match.exact([
                    { deviceName: '/dev/xvda', ebs: { encrypted: true, kmsKeyID: 'alias/legacy' } },
                    { deviceName: '/dev/xvdb', ebs: { encrypted: true, kmsKeyID: 'alias/current' } },
                    { deviceName: '/dev/xvdc', ebs: { encrypted: true, kmsKeyID: 'alias/new' } },
                ]),
            },
        })]),
    });
});
