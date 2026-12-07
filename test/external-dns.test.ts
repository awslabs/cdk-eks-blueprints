import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as blueprints from '../lib';

test("External DNS policy grants the upstream hosted zone actions, scoped to the hosted zones", async () => {
    const app = new cdk.App();

    const blueprint = await blueprints.EksBlueprint.builder()
        .account('123456789').region('us-west-2')
        .version("auto")
        .resourceProvider(blueprints.GlobalResources.HostedZone, new blueprints.ImportHostedZoneProvider('hosted-zone-id1', 'my.domain.com'))
        .addOns(new blueprints.ExternalDnsAddOn({ hostedZoneResources: [blueprints.GlobalResources.HostedZone] }))
        .buildAsync(app, 'external-dns-iam');

    const template = Template.fromStack(blueprint);

    // Upstream ExternalDNS AWS policy: ChangeResourceRecordSets, ListResourceRecordSets and
    // ListTagsForResources on the hosted zones (ListTagsForResources is used by --aws-zone-tags).
    // https://github.com/kubernetes-sigs/external-dns/blob/master/docs/tutorials/aws.md
    template.hasResourceProperties("AWS::IAM::Policy", {
        PolicyDocument: {
            Statement: Match.arrayWith([
                Match.objectLike({
                    Action: [
                        "route53:ChangeResourceRecordSets",
                        "route53:ListResourceRecordSets",
                        "route53:ListTagsForResources",
                    ],
                    Resource: {
                        "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, ":route53:::hostedzone/hosted-zone-id1"]],
                    },
                }),
            ]),
        },
    });
});
