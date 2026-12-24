import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { KubernetesVersion } from 'aws-cdk-lib/aws-eks';
import { EksBlueprint, S3CSIDriverAddOn } from '../lib';

test.each([
    ['cn-north-1', 'aws-cn'],
    ['us-east-1', 'aws'],
])('S3 CSI scopes bucket and object access to the partition in %s', async (region, partition) => {
    const app = new App({ context: { '@aws-cdk/core:enablePartitionLiterals': true } });
    const stack = await EksBlueprint.builder()
        .account('123456789012').region(region)
        .version(KubernetesVersion.V1_35)
        .addOns(new S3CSIDriverAddOn({ bucketNames: ['example-bucket'] }))
        .buildAsync(app, 's3-csi');

    const bucketArn = `arn:${partition}:s3:::example-bucket`;
    Template.fromStack(stack).hasResourceProperties('AWS::IAM::Policy', {
        PolicyDocument: {
            Statement: [
                { Sid: 'S3MountpointFullBucketAccess', Resource: bucketArn },
                { Sid: 'S3MountpointFullObjectAccess', Resource: `${bucketArn}/*` },
            ],
        },
    });
});
