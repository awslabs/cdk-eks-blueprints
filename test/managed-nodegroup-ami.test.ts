import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { KubernetesVersion, NodegroupAmiType } from 'aws-cdk-lib/aws-eks';
import { DefaultCapacityType } from 'aws-cdk-lib/aws-eks-v2';
import { EksBlueprint, GenericClusterProvider, GenericClusterProviderV2, ManagedNodeGroup } from '../lib';

test.each(['v1', 'v2'])('managed node group AMI selection with the %s provider', async version => {
    const launchTemplateSpec = { id: 'lt-0123456789abcdef0', version: '1' };
    const managedNodeGroups: ManagedNodeGroup[] = [
        { id: 'external', launchTemplateSpec },
        { id: 'explicit', launchTemplateSpec, amiType: NodegroupAmiType.BOTTLEROCKET_X86_64 },
        { id: 'standard' },
    ];
    const provider = version === 'v1'
        ? new GenericClusterProvider({ managedNodeGroups })
        : new GenericClusterProviderV2({ managedNodeGroups, defaultCapacityType: DefaultCapacityType.NODEGROUP });
    const stack = await EksBlueprint.builder()
        .account('123456789012').region('us-east-1').version(KubernetesVersion.V1_35)
        .clusterProvider(provider)
        .buildAsync(new App(), 'managed-nodes');

    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::EKS::Nodegroup', {
        NodegroupName: 'external',
        LaunchTemplate: { Id: launchTemplateSpec.id, Version: launchTemplateSpec.version },
        AmiType: Match.absent(),
    });
    template.hasResourceProperties('AWS::EKS::Nodegroup', {
        NodegroupName: 'explicit', AmiType: 'BOTTLEROCKET_x86_64',
    });
    template.hasResourceProperties('AWS::EKS::Nodegroup', {
        NodegroupName: 'standard', AmiType: 'AL2023_x86_64_STANDARD',
    });
});
