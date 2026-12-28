import { ServiceAccount } from 'aws-cdk-lib/aws-eks';
import { IGrantable } from 'aws-cdk-lib/aws-iam';
import { ISecret } from 'aws-cdk-lib/aws-secretsmanager';
import { IStringParameter } from 'aws-cdk-lib/aws-ssm';
import { CfnOutput } from 'aws-cdk-lib';
import { Construct } from "constructs";
import * as assert from "assert";
import { SecretsStoreAddOn } from '../..';
import { ClusterAddOn, ClusterInfo, Values } from '../../spi';
import { SecretProvider } from './secret-provider';

/**
 * CsiSecret Props
 */
export interface CsiSecretProps {
    /**
     * Implementation of the secret provider that returns a reference to an Secrets Manager entry or Blueprints Parameter.
     */
    secretProvider: SecretProvider;

    /**
     * For secrets containing JSON structure, an optional JMES Path (https://jmespath.org/) object to decompose individual keys as separate
     * secret object data.
     */
    jmesPath?: JmesPathObject[];

    /**
     * Kubernetes secret for cases when CSI secret should create a standard Kubernetes Secret object.
     */
    kubernetesSecret?: KubernetesSecret;
}

export interface JmesPathObject {
    objectAlias: string,
    path: string
}

/**
 * Configuration for Kubernetes Secrets
 */
export interface KubernetesSecret {

    /**
     * Kubernetes Secret Name
     */
    secretName: string;

    /**
     * An alias for the AWS secret once it is synced as a Kubernetes secret.
     */
    secretAlias?: string;

    /**
     * Type of Kubernetes Secret
     */
    type?: KubernetesSecretType

    /**
     * Secret Labels
     */
    labels?: Values;

    /**
     * Kubernetes SecretObject Data
     */
    data?: KubernetesSecretObjectData[];
}

/**
 * Data for Kubernetes Secrets
 */
interface KubernetesSecretObjectData {

    /**
     * Name of the AWS Secret that is synced
     */
    objectName?: string;

    /**
     * Kubernetes Secret Key
     */
    key?: string;
}

enum AwsSecretType {
    SSMPARAMETER = 'ssmparameter',
    SECRETSMANAGER = 'secretsmanager'
}

export enum KubernetesSecretType {
    OPAQUE = 'Opaque',
    BASIC_AUTH = 'kubernetes.io/basic-auth',
    TOKEN = 'bootstrap.kubernetes.io/token',
    DOCKER_CONFIG_JSON = 'kubernetes.io/dockerconfigjson',
    DOCKER_CONFIG = 'kubernetes.io/dockercfg',
    SSH_AUTH = 'kubernetes.io/ssh-auth',
    SERVICE_ACCOUNT_TOKEN = 'kubernetes.io/service-account-token',
    TLS = 'kubernetes.io/tls'
}

interface ParameterObject {
    objectName: string;
    objectType: string;
    objectAlias?: string;
    jmesPath?: JmesPathObject[];
}

function createParameterObject(csiSecret: CsiSecretProps, secretName: string, secretType: AwsSecretType, secretAlias?: string) {
    const result: ParameterObject = {
        objectName: secretName,
        objectType: secretType,
    };
    if (csiSecret.jmesPath) {
        result.jmesPath = csiSecret.jmesPath;
    }
    if (secretAlias) {
        result.objectAlias = secretAlias;
    }
    return result;
}


/**
 * Grants secret access to pods that authenticate with EKS Pod Identity instead of IRSA. The
 * SecretProviderClass sets `usePodIdentity: "true"`, so ASCP exchanges the mounting pod's
 * service-account token through the Pod Identity Agent.
 */
export interface PodIdentitySecretAccess {
    /**
     * IAM roles bound (through Pod Identity associations) to the service accounts of every
     * pod that mounts this SecretProviderClass. Each is granted read access to the secrets.
     */
    readonly roles: IGrantable[];

    /**
     * Namespace of the pods, where the SecretProviderClass and synced Secrets are created.
     */
    readonly namespace: string;

    /**
     * Constructs the SecretProviderClass must be created after, e.g. the Pod Identity
     * associations and the namespace.
     */
    readonly dependsOn?: Construct[];
}

function isPodIdentityAccess(access: ServiceAccount | PodIdentitySecretAccess): access is PodIdentitySecretAccess {
    return Array.isArray((access as PodIdentitySecretAccess).roles);
}

/**
 * True when the mounting pods authenticate with EKS Pod Identity: either explicit
 * {@link PodIdentitySecretAccess}, or a ServiceAccount created with
 * `identityType: IdentityType.POD_IDENTITY`, which CDK gives an `Association` child.
 */
function usesPodIdentity(access: ServiceAccount | PodIdentitySecretAccess): boolean {
    return isPodIdentityAccess(access) || access.node.tryFindChild('Association') !== undefined;
}

export class SecretProviderClass {

    private parameterObjects: ParameterObject[];
    private kubernetesSecrets: KubernetesSecret[];
    private csiSecrets: CsiSecretProps[];
    private secretProviderClassPromise: Promise<Construct>;

    /**
     * @param serviceAccount the IRSA service account of the mounting pods, or the
     *   {@link PodIdentitySecretAccess} roles when the pods use EKS Pod Identity.
     */
    constructor(private clusterInfo: ClusterInfo, private serviceAccount: ServiceAccount | PodIdentitySecretAccess, private secretProviderClassName: string, ...csiSecrets: CsiSecretProps[]) {
        this.parameterObjects = [];
        this.kubernetesSecrets = [];
        this.csiSecrets = csiSecrets;
        this.secretProviderClassPromise = this.setupSecrets();
    }

    public addDependent(...constructs: Construct[]) {
        this.secretProviderClassPromise.then(secretProviderClass => {
            constructs.forEach(dependent => dependent.node.addDependency(secretProviderClass));
        });
    }

    /**
     * Optionally returns volume mounts for a pod or helm chart that supports volume mounts.
     */
    public getVolumeMounts(volumeName: string, mountPath?: string): Values {
        return {
            "volumes": [
                {
                    name: volumeName,
                    csi: {
                        driver: "secrets-store.csi.k8s.io",
                        readOnly: true,
                        volumeAttributes: {
                            secretProviderClass: this.secretProviderClassName
                        }
                    }
                }
            ],
            "volumeMounts": [
                {
                    name: volumeName,
                    mountPath: mountPath ?? "/mnt/secret-store"
                }
            ]
        };
    }

    /**
     * Setup CSI secrets
     * @param clusterInfo
     */
    protected setupSecrets(): Promise<Construct> {
        const secretsDriverPromise = this.clusterInfo.getScheduledAddOn(SecretsStoreAddOn.name);
        assert(secretsDriverPromise != null, 'SecretsStoreAddOn is required to setup secrets but is not provided in the add-ons.');

        this.assertPodIdentityAgent();
        this.addPolicyToServiceAccount();

        // Create and apply SecretProviderClass manifest
        return secretsDriverPromise!.then(secretsDriver =>
            this.createSecretProviderClass(secretsDriver!)
        );
    }

    /**
     * Creates Service Account for CSI Secrets driver and sets up the IAM Policies
     * needed to access the AWS Secrets
     * @param clusterInfo
     * @param serviceAccount
     */
    protected addPolicyToServiceAccount() {
        this.csiSecrets.forEach((csiSecret) => {
            const data: KubernetesSecretObjectData[] = [];
            let kubernetesSecret: KubernetesSecret;
            let secretName: string;
            const secret: ISecret | IStringParameter = csiSecret.secretProvider.provide(this.clusterInfo);
            const secretAlias: string | undefined = csiSecret.kubernetesSecret?.secretAlias;

            if (Object.hasOwnProperty.call(secret, 'secretArn')) {
                const secretManagerSecret = secret as ISecret;
                secretName = secretManagerSecret.secretName;
                const parameterObject = createParameterObject(csiSecret, secretName, AwsSecretType.SECRETSMANAGER, secretAlias);
                this.parameterObjects.push(parameterObject);
                this.grantees().forEach(grantee => secretManagerSecret.grantRead(grantee));
            }
            else {
                const ssmSecret = secret as IStringParameter;
                secretName = ssmSecret.parameterName;
                const parameterObject = createParameterObject(csiSecret, secretName, AwsSecretType.SSMPARAMETER, secretAlias);
                this.parameterObjects.push(parameterObject);
                this.grantees().forEach(grantee => ssmSecret.grantRead(grantee));
            }

            if (csiSecret.kubernetesSecret) {
                if (csiSecret.kubernetesSecret.data) {
                    csiSecret.kubernetesSecret.data.forEach((item) => {
                        const dataObject: KubernetesSecretObjectData = {
                            objectName: item.objectName ?? secretName,
                            key: item.key ?? secretName
                        };
                        data.push(dataObject);
                    });
                }
                else {
                    const dataObject: KubernetesSecretObjectData = {
                        objectName: secretName,
                        key: secretName
                    };
                    data.push(dataObject);
                }
                kubernetesSecret = {
                    secretName: csiSecret.kubernetesSecret.secretName,
                    type: csiSecret.kubernetesSecret.type ?? KubernetesSecretType.OPAQUE,
                    labels: csiSecret.kubernetesSecret.labels ?? undefined,
                    data,
                };
                this.kubernetesSecrets.push(kubernetesSecret);
            }
        });
    }

    /**
     * Without the agent, Pod Identity credentials never reach the pod and every mount fails.
     * Auto Mode runs the agent itself. Checks the blueprint's add-on list rather than the
     * scheduled add-ons, so add-on order doesn't matter.
     */
    private assertPodIdentityAgent() {
        if (!usesPodIdentity(this.serviceAccount) || this.clusterInfo.autoMode) {
            return;
        }
        let addOns: ClusterAddOn[] | undefined;
        try {
            addOns = this.clusterInfo.getResourceContext()?.blueprintProps?.addOns;
        } catch {
            addOns = undefined;
        }
        const found = addOns?.some(addOn => addOn.constructor.name === "EksPodIdentityAgentAddOn")
            ?? this.clusterInfo.getScheduledAddOn("EksPodIdentityAgentAddOn") !== undefined;
        assert(found, `SecretProviderClass ${this.secretProviderClassName} uses EKS Pod Identity, `
            + "which requires EksPodIdentityAgentAddOn (built in on Auto Mode).");
    }

    private grantees(): IGrantable[] {
        return isPodIdentityAccess(this.serviceAccount) ? this.serviceAccount.roles : [this.serviceAccount];
    }

    /**
     * Create and apply the SecretProviderClass manifest
     * @param clusterInfo
     * @param serviceAccount
     * @param csiDriver
     */
    protected createSecretProviderClass(csiDriver: Construct): Construct {
        const cluster = this.clusterInfo.cluster;
        const secretProviderClass = this.secretProviderClassName;
        const explicitAccess = isPodIdentityAccess(this.serviceAccount);
        const podIdentity = usesPodIdentity(this.serviceAccount);
        const namespace = explicitAccess
            ? (this.serviceAccount as PodIdentitySecretAccess).namespace
            : (this.serviceAccount as ServiceAccount).serviceAccountNamespace;
        const parameters: Values = { objects: JSON.stringify(this.parameterObjects) };
        if (podIdentity) {
            parameters.usePodIdentity = 'true';
        }
        const secretProviderClassManifest = cluster.addManifest(secretProviderClass, {
            apiVersion: 'secrets-store.csi.x-k8s.io/v1alpha1',
            kind: 'SecretProviderClass',
            metadata: {
                name: secretProviderClass,
                namespace
            },
            spec: {
                provider: 'aws',
                parameters,
                secretObjects: this.kubernetesSecrets
            }
        });

        if (explicitAccess) {
            secretProviderClassManifest.node.addDependency(csiDriver, ...((this.serviceAccount as PodIdentitySecretAccess).dependsOn ?? []));
        } else {
            secretProviderClassManifest.node.addDependency(this.serviceAccount as ServiceAccount, csiDriver);
        }

        const outputId = explicitAccess
            ? `${namespace}-${secretProviderClass}-secret-provider-class`
            : `${(this.serviceAccount as ServiceAccount).serviceAccountName}-secret-provider-class `;
        new CfnOutput(cluster.stack, outputId, {
            value: secretProviderClass
        });

        return secretProviderClassManifest;
    }
}
