import { CfnJson } from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import { Construct } from "constructs";

/**
 * Tag the controller puts on every AWS resource it creates; write access is scoped to it.
 */
const MANAGED_BY_TAG = "gateway.elbproxy.aws/managed-by";

/**
 * Controller IAM policy for elb-envoy-remote-infra-provider, mirroring upstream
 * `k8s/iam-policy.json` (v1.0.0). Write access is scoped to resources tagged
 * `gateway.elbproxy.aws/managed-by`. The one exception is ingress rules on node security
 * groups tagged `kubernetes.io/cluster/<clusterName>`.
 *
 * `clusterName` may be a token, so the condition key that embeds it is resolved through
 * {@link CfnJson}.
 *
 * @see https://github.com/aws/elb-envoy-remote-infra-provider/blob/v1.0.0/k8s/iam-policy.json
 */
export function elbEnvoyControllerPolicyDocument(scope: Construct, clusterName: string): iam.PolicyDocument {
  const managedResource = { Null: { [`aws:ResourceTag/${MANAGED_BY_TAG}`]: "false" } };
  const nodeSgCondition = new CfnJson(scope, "elb-envoy-node-sg-condition", {
    value: { [`aws:ResourceTag/kubernetes.io/cluster/${clusterName}`]: "false" },
  });

  return new iam.PolicyDocument({
    statements: [
      new iam.PolicyStatement({
        sid: "EC2ReadOnly",
        actions: [
          "ec2:DescribeAvailabilityZones",
          "ec2:DescribeInstances",
          "ec2:DescribeRouteTables",
          "ec2:DescribeSecurityGroups",
          "ec2:DescribeSubnets",
          "ec2:DescribeVpcs",
          "ec2:GetSecurityGroupsForVpc",
          "ec2:ValidateSecurityGroupQuotasForInterface",
        ],
        resources: ["*"],
      }),
      new iam.PolicyStatement({
        sid: "EC2CreateSecurityGroup",
        actions: ["ec2:CreateSecurityGroup"],
        resources: ["*"],
      }),
      new iam.PolicyStatement({
        sid: "EC2TagOnCreate",
        actions: ["ec2:CreateTags"],
        resources: ["arn:aws:ec2:*:*:security-group/*"],
        conditions: {
          StringEquals: { "ec2:CreateAction": "CreateSecurityGroup" },
          Null: { [`aws:RequestTag/${MANAGED_BY_TAG}`]: "false" },
        },
      }),
      new iam.PolicyStatement({
        sid: "EC2TagManagedResources",
        actions: ["ec2:CreateTags", "ec2:DeleteTags"],
        resources: ["arn:aws:ec2:*:*:security-group/*"],
        conditions: managedResource,
      }),
      new iam.PolicyStatement({
        sid: "EC2SGRulesManagedResources",
        actions: ["ec2:AuthorizeSecurityGroupIngress", "ec2:RevokeSecurityGroupIngress", "ec2:DeleteSecurityGroup"],
        resources: ["*"],
        conditions: managedResource,
      }),
      new iam.PolicyStatement({
        sid: "EC2SGRulesNodeSG",
        actions: ["ec2:AuthorizeSecurityGroupIngress", "ec2:RevokeSecurityGroupIngress"],
        resources: ["*"],
        conditions: { Null: nodeSgCondition },
      }),
      new iam.PolicyStatement({
        sid: "IAMCreateServiceLinkedRole",
        actions: ["iam:CreateServiceLinkedRole"],
        resources: ["*"],
        conditions: { StringEquals: { "iam:AWSServiceName": "elasticloadbalancing.amazonaws.com" } },
      }),
      new iam.PolicyStatement({
        sid: "IAMPassProxyRole",
        actions: ["iam:PassRole"],
        resources: ["*"],
        conditions: { StringEquals: { "iam:PassedToService": "elasticloadbalancing.amazonaws.com" } },
      }),
      new iam.PolicyStatement({
        sid: "ELBProxyCreate",
        actions: ["elasticloadbalancing:CreateProxy"],
        resources: ["*"],
      }),
      new iam.PolicyStatement({
        sid: "ELBProxyInstance",
        actions: [
          "elasticloadbalancing:DeleteProxy",
          "elasticloadbalancing:GetProxy",
          "elasticloadbalancing:TagResource",
          "elasticloadbalancing:UntagResource",
          "elasticloadbalancing:ListTagsForResource",
          "elasticloadbalancing:ListProxyAttributes",
          "elasticloadbalancing:GetProxyAttributes",
          "elasticloadbalancing:UpdateProxyAttributes",
          "elasticloadbalancing:UpdateProxyNetworkConfiguration",
          "elasticloadbalancing:UpdateProxyConfiguration",
        ],
        resources: ["arn:aws:elasticloadbalancing:*:*:proxy/*"],
        conditions: managedResource,
      }),
      new iam.PolicyStatement({
        sid: "WAFAssociateWebACL",
        actions: ["wafv2:AssociateWebACL"],
        resources: ["arn:aws:wafv2:*:*:regional/webacl/*/*"],
      }),
      new iam.PolicyStatement({
        sid: "ELBProxyWafAssociation",
        actions: [
          "elasticloadbalancing:CreateProxyWafAssociation",
          "elasticloadbalancing:DeleteProxyWafAssociation",
          "elasticloadbalancing:GetProxyWafAssociation",
          "elasticloadbalancing:ListProxyWafAssociations",
        ],
        resources: ["*"],
      }),
      new iam.PolicyStatement({
        sid: "CustomerKmsDescribe",
        actions: ["kms:DescribeKey"],
        resources: ["*"],
      }),
      new iam.PolicyStatement({
        sid: "CustomerKmsCryptoOps",
        actions: ["kms:GenerateDataKey", "kms:Decrypt"],
        resources: ["*"],
        conditions: {
          StringLike: {
            "kms:EncryptionContext:aws:elasticloadbalancing:proxy-arn": "arn:aws:elasticloadbalancing:*:*:proxy/*",
          },
        },
      }),
      new iam.PolicyStatement({
        sid: "TaggingGetResources",
        actions: ["tag:GetResources"],
        resources: ["*"],
      }),
    ],
  });
}
