import { Duration, Names, CfnOutput } from "aws-cdk-lib";
import { Rule } from "aws-cdk-lib/aws-events";
import { SqsQueue } from "aws-cdk-lib/aws-events-targets";
import { Cluster, IpFamily } from "aws-cdk-lib/aws-eks";
import * as iam from "aws-cdk-lib/aws-iam";
import * as sqs from "aws-cdk-lib/aws-sqs";
import { Construct } from "constructs";
import { merge } from "ts-deepmerge";
import * as utils from "../../utils";
import { ClusterInfo, ClusterPostDeploy, Team } from "../../spi";
import * as semver from "semver";
import * as assert from "assert";
import { HelmAddOn, HelmAddOnProps, HelmAddOnUserProps } from "../helm-addon";
import { KarpenterControllerPolicyV1Groups } from "./iam";
import { Ec2NodeClassV1Spec, NodePoolV1Spec, KARPENTER, RELEASE } from "./types";
import { Cluster as Clusterv2, AccessEntryType } from 'aws-cdk-lib/aws-eks-v2';
import * as md5 from "ts-md5";
import { userLog } from "../../utils/log-utils";
import {
    KarpenterDraProps, MIN_KARPENTER_CONSUMABLE_CAPACITY_K8S_VERSION, MIN_KARPENTER_DRA_K8S_VERSION,
    MIN_KARPENTER_DRA_VERSION, NVIDIA_CONSUMABLE_CAPACITY_ANNOTATION, KarpenterDraPropsConstraints,
    resolveKarpenterDraGates, setKarpenterDraState,
} from "./dra";

const defaultProps: HelmAddOnProps = {
    name: KARPENTER,
    namespace: "kube-system",
    version: "1.15.3",
    chart: KARPENTER,
    release: KARPENTER,
    repository: "oci://public.ecr.aws/karpenter/karpenter",
};

/**
 * Configuration options for the add-on
 */
export interface KarpenterV1AddOnProps extends HelmAddOnUserProps {
    /**
     * This is the top level nodepool specification. Nodepools launch nodes in response to pods that are unschedulable.
     * A single nodepool is capable of managing a diverse set of nodes.
     * Node properties are determined from a combination of nodepool and pod scheduling constraints.
     */
    nodePoolSpec?: NodePoolV1Spec;

    /**
     * This is the top level spec for the AWS Karpenter Provider
     * It contains configuration necessary to launch instances in AWS.
     */
    ec2NodeClassSpec?: Ec2NodeClassV1Spec;

    /**
     * Flag for enabling Karpenter's native interruption handling
     */
    interruptionHandling?: boolean;

    /**
     * Timeout duration while installing karpenter helm chart using addHelmChart API
     */
    helmChartTimeout?: Duration;

    /**
     * Use Pod Identity.
     * To use EKS Pod Identities
     *  - The cluster must have Kubernetes version 1.24 or later
     *  - Karpenter Pods must be assigned to Linux Amazon EC2 instances
     *  - Karpenter version supports Pod Identity (v0.35.0 or later) see https://docs.aws.amazon.com/eks/latest/userguide/pod-identity.html
     *
     * @see https://docs.aws.amazon.com/eks/latest/userguide/pod-identity.html
     *
     * @default false
     */
    podIdentity?: boolean;

    /**
     * Flag for deploying the karpenter-crd Helm chart to manage CRD lifecycle.
     * When true, the official karpenter-crd chart is deployed before the main karpenter chart,
     * ensuring CRDs are updated on every upgrade — not just on initial install.
     *
     * @default true
     */
    installCRDs?: boolean;

    /**
     * Repository URL for the karpenter-crd Helm chart.
     * Override this when mirroring charts to a private registry.
     *
     * @default "oci://public.ecr.aws/karpenter/karpenter-crd"
     */
    crdRepository?: string;

    /**
     * Dynamic Resource Allocation (DRA) dynamic provisioning (Alpha, Karpenter >= 1.15,
     * Kubernetes >= 1.34). Enables Karpenter's AWS DRA feature gates so it can scale up from
     * zero for pods requesting NVIDIA GPUs or EFA devices via ResourceClaims. Raw
     * `values.settings.enableDRA` / `values.settings.awsFeatureGates` are also honored.
     *
     * @see https://karpenter.sh/docs/tasks/dra/
     * @default - DRA dynamic provisioning disabled (DRA pods can only use existing capacity)
     */
    dra?: KarpenterDraProps;
}

/**
 * Implementation of the Karpenter add-on
 */
@utils.supportsALL
export class KarpenterV1AddOn extends HelmAddOn implements ClusterPostDeploy {
    readonly options: KarpenterV1AddOnProps;

    constructor(props?: KarpenterV1AddOnProps) {
        super({ ...defaultProps, ...props });
        this.options = this.props;
    }

    @utils.conflictsWith("ClusterAutoScalerAddOn")
    @utils.conflictsWithAutoMode(utils.AutoModeConflictType.ALREADY_INSTALLED)
    deploy(clusterInfo: ClusterInfo): Promise<Construct> {
        assert(
            clusterInfo.cluster instanceof Cluster || clusterInfo.clusterv2 instanceof Clusterv2,
            "KarpenterAddOn cannot be used with imported clusters as it requires changes to the cluster authentication."
        );
        assert(
            semver.gte(this.options.version!, "0.32.0"),
            `Karpenter interruption handling requires version >= 0.32.0. Current version: ${this.props.version}`
        );

        assert(
            semver.gte(semver.coerce(clusterInfo.version.version)!, "1.29.0", true),
            `Cluster version must be >= 1.29 for Karpenter interruption handling. Current version: ${clusterInfo.version.version}`
        );
        const cluster: Cluster = clusterInfo.cluster as Cluster;
        const endpoint = cluster.clusterEndpoint;
        const name = cluster.clusterName;
        const partition = cluster.stack.partition;

        const stackName = cluster.stack.stackName;
        const region = cluster.stack.region;

        let values = this.options.values ?? {};

        const interruption = this.options.interruptionHandling || false;
        const podIdentity = this.options.podIdentity || false;

        // NodePool variables
        const labels = this.options.nodePoolSpec?.labels || {};
        const annotations = this.options.nodePoolSpec?.annotations || {};
        const taints = this.options.nodePoolSpec?.taints || [];
        const startupTaints = this.options.nodePoolSpec?.startupTaints || [];
        const requirements = this.options.nodePoolSpec?.requirements || [];
        const disruption = this.options.nodePoolSpec?.disruption || null;
        const limits = this.options.nodePoolSpec?.limits || null;
        const weight = this.options.nodePoolSpec?.weight || null;

        // NodeClass variables

        const subnetSelectorTerms = this.options.ec2NodeClassSpec?.subnetSelectorTerms;
        const sgSelectorTerms = this.options.ec2NodeClassSpec?.securityGroupSelectorTerms;
        const amiFamily = this.options.ec2NodeClassSpec?.amiFamily;

        const amiSelectorTerms = this.options.ec2NodeClassSpec?.amiSelectorTerms;
        const instanceStorePolicy = this.options.ec2NodeClassSpec?.instanceStorePolicy || undefined;
        const userData = this.options.ec2NodeClassSpec?.userData || "";
        const instanceProf = this.options.ec2NodeClassSpec?.instanceProfile;
        const tags = this.options.ec2NodeClassSpec?.tags || {};
        const metadataOptions = this.options.ec2NodeClassSpec?.metadataOptions || {
            httpEndpoint: "enabled",
            httpProtocolIPv6: "disabled",
            httpPutResponseHopLimit: 2,
            httpTokens: "required",
        };

        if (cluster.ipFamily == IpFamily.IP_V6) {
            metadataOptions.httpProtocolIPv6 = "enabled";
        }
        const blockDeviceMappings = this.options.ec2NodeClassSpec?.blockDeviceMappings || [];
        const detailedMonitoring = this.options.ec2NodeClassSpec?.detailedMonitoring || false;

        // Set up the node role and instance profile
        const [karpenterNodeRole] = this.setUpNodeRole(cluster, stackName, region, clusterInfo.clusterv2 as Clusterv2);

        // Create the controller policies. Mirroring upstream Karpenter (aws/karpenter-provider-aws#8690),
        // the controller permissions are attached as several small, purpose-named managed policies
        // instead of one combined policy. The cluster name is embedded repeatedly in the tag-scoped
        // conditions, so a single managed policy can exceed the IAM managed-policy size quota
        // (6,144 chars) for clusters with long names; splitting keeps each policy under the limit.
        const controllerPolicyDocuments = KarpenterControllerPolicyV1Groups(cluster, partition, region);

        // iam:PassRole for the node role belongs with the IAM-integration policy.
        const iamIntegrationDocument = iam.PolicyDocument.fromJson(controllerPolicyDocuments.iamIntegration);
        iamIntegrationDocument.addStatements(
            new iam.PolicyStatement({
                effect: iam.Effect.ALLOW,
                actions: ["iam:PassRole"],
                resources: [`${karpenterNodeRole.roleArn}`],
            })
        );

        const nodeLifecyclePolicy = new iam.ManagedPolicy(cluster, `${RELEASE}-node-lifecycle-policy`, {
            document: iam.PolicyDocument.fromJson(controllerPolicyDocuments.nodeLifecycle),
        });
        const iamIntegrationPolicy = new iam.ManagedPolicy(cluster, `${RELEASE}-iam-integration-policy`, {
            document: iamIntegrationDocument,
        });
        const eksIntegrationPolicy = new iam.ManagedPolicy(cluster, `${RELEASE}-eks-integration-policy`, {
            document: iam.PolicyDocument.fromJson(controllerPolicyDocuments.eksIntegration),
        });
        const resourceDiscoveryPolicy = new iam.ManagedPolicy(cluster, `${RELEASE}-resource-discovery-policy`, {
            document: iam.PolicyDocument.fromJson(controllerPolicyDocuments.resourceDiscovery),
        });
        const zonalShiftPolicy = new iam.ManagedPolicy(cluster, `${RELEASE}-zonal-shift-policy`, {
            document: iam.PolicyDocument.fromJson(controllerPolicyDocuments.zonalShift),
        });

        const controllerManagedPolicies: iam.IManagedPolicy[] = [
            nodeLifecyclePolicy,
            iamIntegrationPolicy,
            eksIntegrationPolicy,
            resourceDiscoveryPolicy,
            zonalShiftPolicy,
        ];

        // Support for Native spot interruption: attach the interruption-queue permissions as their
        // own managed policy (mirrors upstream's InterruptionPolicy), only when enabled.
        if (interruption) {
            const interruptionQueueStatement = this.createInterruptionQueue(cluster, stackName);
            const interruptionPolicy = new iam.ManagedPolicy(cluster, `${RELEASE}-interruption-policy`, {
                document: new iam.PolicyDocument({ statements: [interruptionQueueStatement] }),
            });
            controllerManagedPolicies.push(interruptionPolicy);
        }

        // Create Namespace
        const ns = utils.createNamespace(this.options.namespace!, cluster, true, true);

        let sa: any;
        let saAnnotation: any;
        if (podIdentity) {
            sa = utils.podIdentityAssociationWithPolicies(
                cluster,
                RELEASE,
                this.options.namespace!,
                ...controllerManagedPolicies
            );
            saAnnotation = {};
        } else {
            // identityType left as default (IRSA); the controller permissions are supplied as the
            // named managed policies above.
            sa = utils.createServiceAccountWithPolicy(
                cluster,
                RELEASE,
                this.options.namespace!,
                undefined,
                ...controllerManagedPolicies
            );
            saAnnotation = { "eks.amazonaws.com/role-arn": sa.role.roleArn };
        }
        sa.node.addDependency(ns);

        // Create global helm values based on v1beta1 migration as shown below:
        // https://karpenter.sh/v0.32/upgrading/v1beta1-migration/#helm-values
        let globalSettings = { clusterName: name, clusterEndpoint: endpoint };

        globalSettings = merge(globalSettings, { interruptionQueue: interruption ? stackName : "" });

        utils.setPath(values, "settings", merge(globalSettings, values?.settings ?? {}));

        // DRA dynamic provisioning (Karpenter >= 1.15)
        const draGates = this.configureDra(clusterInfo, values);

        // Let Helm create the service account if using pod identity
        const saValues = {
            serviceAccount: { create: podIdentity, name: RELEASE, annotations: saAnnotation },
        };

        values = merge(values, saValues);

        // Timeout for helm chart installations
        const helmChartTimeout = this.options.helmChartTimeout || Duration.minutes(5);

        // Deploy the karpenter-crd Helm chart for CRD lifecycle management
        const installCRDs = this.options.installCRDs !== false; // default true

        let crdChart: Construct | undefined;
        if (installCRDs) {
            const crdChartName = "karpenter-crd";
            crdChart = cluster.addHelmChart(crdChartName, {
                chart: crdChartName,
                repository: this.options.crdRepository ?? "oci://public.ecr.aws/karpenter/karpenter-crd",
                namespace: this.options.namespace!,
                release: crdChartName,
                version: this.options.version!,
                wait: true,
                timeout: helmChartTimeout,
                createNamespace: false,
            });
            crdChart.node.addDependency(ns);
        }

        // Install main karpenter Helm chart
        const karpenterChart = this.addHelmChart(clusterInfo, values, false, true, helmChartTimeout);

        karpenterChart.node.addDependency(sa);
        if (crdChart) {
            karpenterChart.node.addDependency(crdChart);
        }

        if (clusterInfo.nodeGroups) {
            clusterInfo.nodeGroups.forEach((n) => karpenterChart.node.addDependency(n));
        }

        // Deploy Provisioner (Alpha) or NodePool (Beta) CRD based on the Karpenter Version
        if (this.options.nodePoolSpec) {
            const pool = {
                apiVersion: "karpenter.sh/v1",
                kind: "NodePool",
                metadata: { name: "default-nodepool" },
                spec: {
                    template: {
                        metadata: { labels: labels, annotations: annotations },
                        spec: {
                            nodeClassRef: {
                                name: "default-ec2nodeclass",
                                group: "karpenter.k8s.aws",
                                kind: "EC2NodeClass"
                            },
                            taints: taints,
                            startupTaints: startupTaints,
                            requirements: this.convert(requirements),
                            expireAfter: this.options.nodePoolSpec?.expireAfter
                        },
                    },
                    disruption: disruption,
                    limits: limits,
                    weight: weight,
                },
            };

            const poolManifest = cluster.addManifest("default-pool", pool);
            poolManifest.node.addDependency(karpenterChart);

            // Deploy AWSNodeTemplate (Alpha) or EC2NodeClass (Beta) CRD based on the Karpenter Version
            if (this.options.ec2NodeClassSpec) {
                let ec2Node;
                const ec2NodeClassAnnotations: { [key: string]: string } = {};
                if (this.options.dra?.nvidiaConsumableCapacity !== undefined) {
                    ec2NodeClassAnnotations[NVIDIA_CONSUMABLE_CAPACITY_ANNOTATION] = `${this.options.dra.nvidiaConsumableCapacity}`;
                }

                ec2Node = {
                    apiVersion: "karpenter.k8s.aws/v1",
                    kind: "EC2NodeClass",
                    metadata: Object.keys(ec2NodeClassAnnotations).length > 0
                        ? { name: "default-ec2nodeclass", annotations: ec2NodeClassAnnotations }
                        : { name: "default-ec2nodeclass" },
                    spec: {
                        amiFamily: amiFamily,
                        subnetSelectorTerms: subnetSelectorTerms,
                        securityGroupSelectorTerms: sgSelectorTerms,
                        amiSelectorTerms: amiSelectorTerms ? amiSelectorTerms : [],
                        userData: userData,
                        tags: tags,
                        metadataOptions: metadataOptions,
                        blockDeviceMappings: blockDeviceMappings,
                        detailedMonitoring: detailedMonitoring,
                    },
                };

                // Provide custom Instance Profile to replace role if provided, else use the role created with the addon
                if (instanceProf) {
                    ec2Node = merge(ec2Node, { spec: { instanceProfile: instanceProf } });
                } else {
                    ec2Node = merge(ec2Node, { spec: { role: karpenterNodeRole.roleName } });
                }

                // Instance Store Policy added for v0.34.0 and up
                if (instanceStorePolicy) {
                    ec2Node = merge(ec2Node, { spec: { instanceStorePolicy: instanceStorePolicy } });
                }

                const nodeManifest = cluster.addManifest("default-node-template", ec2Node);
                nodeManifest.node.addDependency(karpenterChart);
                poolManifest.node.addDependency(nodeManifest);
            }
        }

        setKarpenterDraState(clusterInfo, { version: this.options.version!, ...draGates });

        return Promise.resolve(karpenterChart);
    }

    /**
     * Once all addons are scheduled, warn when a Karpenter DRA gate is on but the matching
     * DRA driver is not part of the blueprint: Karpenter would launch nodes for ResourceClaims
     * that no driver can serve. Drivers installed outside the blueprint are not detected,
     * so this is only a warning.
     */
    postDeploy(clusterInfo: ClusterInfo, _teams: Team[]): void {
        const gates = resolveKarpenterDraGates(this.options.dra, this.options.values ?? {});
        // Looked up by add-on id, which defaults to the class name: a driver add-on given a
        // custom id isn't found, so the warning says so.
        const idNote = " (Add-ons are matched by id; ignore this if the driver add-on has a custom id or is installed outside the blueprint.)";
        if (gates.nvidiaGpu && !clusterInfo.getProvisionedAddOn("GpuOperatorAddon")) {
            userLog.warn("KarpenterV1AddOn: DRA NVIDIA GPU dynamic provisioning is enabled but no GpuOperatorAddon "
                + "is in this blueprint. Ensure the NVIDIA DRA driver (gpu.nvidia.com) runs on the DRA "
                + "NodePools, or Karpenter will launch nodes that can never serve the claims." + idNote);
        }
        if (gates.efa && !clusterInfo.getProvisionedAddOn("DranetAddOn")) {
            userLog.warn("KarpenterV1AddOn: DRA EFA dynamic provisioning is enabled but no EFA DRA driver add-on "
                + "(DRANET) is in this blueprint. Ensure DRANET (dra.net) runs on the DRA NodePools, or Karpenter "
                + "will launch nodes that can never serve the claims." + idNote);
        }
    }

    /**
     * Validates the DRA options and maps them onto the chart's AWS feature gates.
     * Uses the per-driver gates rather than `settings.enableDRA`, which the chart refuses to
     * render together with `awsFeatureGates` or `ignoreDRARequests`. Enabling either gate makes
     * Karpenter set `IGNORE_DRA_REQUESTS=false` itself.
     */
    private configureDra(clusterInfo: ClusterInfo, values: any): { nvidiaGpu: boolean; efa: boolean } {
        const dra = this.options.dra;
        const settings = values.settings ?? {};
        const gates = resolveKarpenterDraGates(dra, values);

        if (dra && settings.enableDRA !== undefined && (dra.nvidiaGpu !== undefined || dra.efa !== undefined)) {
            throw new Error("KarpenterV1AddOn: `dra.nvidiaGpu`/`dra.efa` cannot be combined with "
                + "`values.settings.enableDRA` (the chart fails to render). Use one or the other.");
        }

        if (dra) {
            utils.validateConstraints(new KarpenterDraPropsConstraints, "KarpenterV1AddOnProps.dra", dra);
        }

        const consumable = dra?.nvidiaConsumableCapacity;
        if (!gates.nvidiaGpu && !gates.efa && consumable === undefined) {
            return gates;
        }

        assert(semver.gte(semver.coerce(this.options.version!)!, MIN_KARPENTER_DRA_VERSION),
            `KarpenterV1AddOn: DRA dynamic provisioning requires Karpenter >= ${MIN_KARPENTER_DRA_VERSION}. `
            + `Current version: ${this.options.version}`);

        const k8s = clusterInfo.version?.version;
        const k8sVersion = k8s && k8s !== "auto" ? semver.coerce(k8s) : null;
        assert(!k8sVersion || semver.gte(k8sVersion, MIN_KARPENTER_DRA_K8S_VERSION),
            `KarpenterV1AddOn: DRA dynamic provisioning requires Kubernetes >= ${MIN_KARPENTER_DRA_K8S_VERSION}. `
            + `Current version: ${k8s}`);

        if (consumable !== undefined) {
            assert(gates.nvidiaGpu,
                "KarpenterV1AddOn: `dra.nvidiaConsumableCapacity` requires NVIDIA GPU DRA (`dra.nvidiaGpu: true`).");
            assert(!k8sVersion || semver.gte(k8sVersion, MIN_KARPENTER_CONSUMABLE_CAPACITY_K8S_VERSION),
                `KarpenterV1AddOn: \`dra.nvidiaConsumableCapacity\` (GPU time-slicing) requires Kubernetes >= `
                + `${MIN_KARPENTER_CONSUMABLE_CAPACITY_K8S_VERSION}. Current version: ${k8s}`);
            assert(this.options.nodePoolSpec && this.options.ec2NodeClassSpec,
                "KarpenterV1AddOn: `dra.nvidiaConsumableCapacity` annotates the default EC2NodeClass, so "
                + "`nodePoolSpec` and `ec2NodeClassSpec` must be set.");
        }

        if (dra?.nvidiaGpu !== undefined) {
            utils.setPath(values, "settings.awsFeatureGates.draNVIDIAGPU", dra.nvidiaGpu);
        }
        if (dra?.efa !== undefined) {
            utils.setPath(values, "settings.awsFeatureGates.draEFA", dra.efa);
        }
        return gates;
    }

    /**
     * Helper function to convert a key-pair values (with an operator)
     * of spec configurations to appropriate json format for addManifest function
     * @param reqs
     * @returns newReqs
     * */
    protected convert(reqs: { key: string; operator: string; values: string[] }[]): any[] {
        const newReqs = [];
        for (let req of reqs) {
            const key = req["key"];
            const op = req["operator"];
            const val = req["values"];
            const requirement = { key: key, operator: op, values: val };
            newReqs.push(requirement);
        }
        return newReqs;
    }

    /**
     * Helper function to set up the Karpenter Node Role and Instance Profile
     * Outputs to CloudFormation and map the role to the aws-auth ConfigMap
     * @param cluster EKS Cluster
     * @param stackName Name of the stack
     * @param region Region of the stack
     * @returns [karpenterNodeRole, karpenterInstanceProfile]
     */
    private setUpNodeRole(
        cluster: Cluster,
        stackName: string,
        region: string,
        clusterv2?: Clusterv2,
    ): [iam.Role, iam.CfnInstanceProfile] {
        // Set up Node Role
        const karpenterNodeRole = new iam.Role(cluster, "karpenter-node-role", {
            assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
            managedPolicies: [
                iam.ManagedPolicy.fromAwsManagedPolicyName("AmazonEKSWorkerNodePolicy"),
                iam.ManagedPolicy.fromAwsManagedPolicyName("AmazonEKS_CNI_Policy"),
                iam.ManagedPolicy.fromAwsManagedPolicyName("AmazonEC2ContainerRegistryReadOnly"),
                iam.ManagedPolicy.fromAwsManagedPolicyName("AmazonSSMManagedInstanceCore"),
            ],
            //roleName: `KarpenterNodeRole-${name}` // let role name to be generated as unique
        });

        // Attach ipv6 related policies based on cluster IPFamily
        if (cluster.ipFamily === IpFamily.IP_V6) {
            const nodeIpv6Policy = new iam.Policy(cluster, "karpenter-node-Ipv6-Policy", {
                document: utils.getEKSNodeIpv6PolicyDocument(),
            });
            karpenterNodeRole.attachInlinePolicy(nodeIpv6Policy);
        }

        // Set up Instance Profile
        const instanceProfileName = md5.Md5.hashStr(stackName + region);
        const karpenterInstanceProfile = new iam.CfnInstanceProfile(
            cluster,
            "karpenter-instance-profile",
            {
                roles: [karpenterNodeRole.roleName],
                instanceProfileName: `KarpenterNodeInstanceProfile-${instanceProfileName}`,
                path: "/",
            }
        );
        karpenterInstanceProfile.node.addDependency(karpenterNodeRole);

        const clusterId = Names.uniqueId(cluster);

        //Cfn output for Node Role in case of needing to add additional policies
        new CfnOutput(cluster.stack, "Karpenter Instance Node Role", {
            value: karpenterNodeRole.roleName,
            description: "Karpenter add-on Node Role name",
            exportName: clusterId + "KarpenterNodeRoleName",
        });
        //Cfn output for Instance Profile for creating additional provisioners
        new CfnOutput(cluster.stack, "Karpenter Instance Profile name", {
            value: karpenterInstanceProfile ? karpenterInstanceProfile.instanceProfileName! : "none",
            description: "Karpenter add-on Instance Profile name",
            exportName: clusterId + "KarpenterInstanceProfileName",
        });

        if (cluster instanceof Cluster) {
            // Map Node Role to aws-auth
            cluster.awsAuth.addRoleMapping(karpenterNodeRole, {
                groups: ["system:bootstrappers", "system:nodes"],
                username: "system:node:{{EC2PrivateDNSName}}",
            });
        } else if (clusterv2) {
            clusterv2.grantAccess("KarpenterNodeRoleAccess", karpenterNodeRole.roleArn, [], {
                accessEntryType: AccessEntryType.EC2_LINUX
            });
        }

        return [karpenterNodeRole, karpenterInstanceProfile];
    }

    private createInterruptionQueue(cluster: Cluster, stackName: string): iam.PolicyStatement {
        // Create Interruption Queue
        const queue = new sqs.Queue(cluster.stack, "karpenter-queue", {
            queueName: stackName,
            retentionPeriod: Duration.seconds(300),
        });

        queue.addToResourcePolicy(
            new iam.PolicyStatement({
                sid: "EC2InterruptionPolicy",
                effect: iam.Effect.ALLOW,
                principals: [
                    new iam.ServicePrincipal("sqs.amazonaws.com"),
                    new iam.ServicePrincipal("events.amazonaws.com"),
                ],
                actions: ["sqs:SendMessage"],
                resources: [`${queue.queueArn}`],
            })
        );

        // Add Interruption Rules
        new Rule(cluster.stack, "schedule-change-rule", {
            eventPattern: { source: ["aws.health"], detailType: ["AWS Health Event"] },
        }).addTarget(new SqsQueue(queue));

        new Rule(cluster.stack, "spot-interruption-rule", {
            eventPattern: { source: ["aws.ec2"], detailType: ["EC2 Spot Instance Interruption Warning"] },
        }).addTarget(new SqsQueue(queue));

        new Rule(cluster.stack, "rebalance-rule", {
            eventPattern: { source: ["aws.ec2"], detailType: ["EC2 Instance Rebalance Recommendation"] },
        }).addTarget(new SqsQueue(queue));

        new Rule(cluster.stack, "inst-state-change-rule", {
            eventPattern: { source: ["aws.ec2"], detailType: ["C2 Instance State-change Notification"] },
        }).addTarget(new SqsQueue(queue));

        // Create and return the interruption queue policy statement
        return new iam.PolicyStatement({
            effect: iam.Effect.ALLOW,
            actions: [
                "sqs:DeleteMessage",
                "sqs:GetQueueUrl",
                "sqs:GetQueueAttributes",
                "sqs:ReceiveMessage",
            ],
            resources: [`${queue.queueArn}`],
        });
    }
}
