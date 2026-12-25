import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as blueprints from '../lib';
import { KubernetesVersion } from 'aws-cdk-lib/aws-eks';

test("Cluster autoscaler correctly is using correct defaults if EKS version is not defined in the version map", () => {
    const app = new cdk.App();

    const stack = blueprints.EksBlueprint.builder()
        .account('123456789').region('us-west-2')
        .version(KubernetesVersion.V1_28)
        .addOns(new blueprints.ClusterAutoScalerAddOn())
        .build(app, "ca-stack-127");

    const template = Template.fromStack(stack);

    template.hasResource("Custom::AWSCDK-EKS-HelmChart", {
        Properties: {
            Version: "9.34.0",
        },
    });
});


test("Cluster autoscaler correctly is using correct version for 1.26", () => {
    const app = new cdk.App();

    const stack = blueprints.EksBlueprint.builder()
        .account('123456789').region('us-west-2')
        .version(KubernetesVersion.V1_27)
        .addOns(new blueprints.ClusterAutoScalerAddOn())
        .build(app, "ca-stack-126");

    const template = Template.fromStack(stack);

    template.hasResource("Custom::AWSCDK-EKS-HelmChart", {
        Properties: {
            Version: "9.33.0",
        },
    });
});


test("Cluster autoscaler correctly is using correct version for 1.26 specified as string", () => {
    const app = new cdk.App();

    const stack = blueprints.EksBlueprint.builder()
        .account('123456789').region('us-west-2')
        .version(KubernetesVersion.of("1.26"))
        .addOns(new blueprints.ClusterAutoScalerAddOn())
        .build(app, "ca-stack-127");

    const template = Template.fromStack(stack);

    template.hasResource("Custom::AWSCDK-EKS-HelmChart", {
        Properties: {
            Version: "9.29.0",
        },
    });
});

test("Cluster autoscaler policy grants the actions in the upstream full-features policy", () => {
    const app = new cdk.App();

    const stack = blueprints.EksBlueprint.builder()
        .account('123456789').region('us-west-2')
        .version(KubernetesVersion.V1_28)
        .addOns(new blueprints.ClusterAutoScalerAddOn())
        .build(app, "ca-stack-iam");

    const template = Template.fromStack(stack);

    // Upstream "Full Cluster Autoscaler Features Policy", required with ASG auto-discovery:
    // https://github.com/kubernetes/autoscaler/blob/master/cluster-autoscaler/cloudprovider/aws/README.md#full-cluster-autoscaler-features-policy-recommended
    template.hasResourceProperties("AWS::IAM::ManagedPolicy", {
        PolicyDocument: {
            Statement: Match.arrayWith([
                Match.objectLike({
                    Action: Match.arrayWith([
                        "autoscaling:DescribeAutoScalingGroups",
                        "autoscaling:DescribeAutoScalingInstances",
                        "autoscaling:DescribeLaunchConfigurations",
                        "autoscaling:DescribeScalingActivities",
                        "autoscaling:SetDesiredCapacity",
                        "autoscaling:TerminateInstanceInAutoScalingGroup",
                        "ec2:DescribeImages",
                        "ec2:DescribeLaunchTemplateVersions",
                        "ec2:DescribeInstanceTypes",
                        "ec2:GetInstanceTypesFromInstanceRequirements",
                        "eks:DescribeNodegroup",
                    ]),
                }),
            ]),
        },
    });
});
