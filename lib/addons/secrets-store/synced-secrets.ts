import { ServiceAccount } from "aws-cdk-lib/aws-eks";
import { ClusterInfo, Values } from "../../spi";
import { CsiSecretProps, PodIdentitySecretAccess, SecretProviderClass } from "./csi-driver-provider-aws-secrets";
import { LookupSecretsManagerSecretByName } from "./secret-provider";

/**
 * A Secrets Manager secret synced into a Kubernetes Secret by the Secrets Store CSI driver.
 */
export interface SyncedSecretsManagerSecret {
    /** Name (or partial ARN) of the existing Secrets Manager secret. */
    readonly secretsManagerName: string;
    /** Name of the Kubernetes Secret to create in the pods' namespace. */
    readonly kubernetesSecretName: string;
    /**
     * How the secret maps to Kubernetes Secret keys:
     *  - a string: the secret is a plain string, stored under this key;
     *  - an object: the secret is JSON, and each entry maps a Kubernetes Secret key to the
     *    JMESPath of a field (e.g. `{ username: "username", password: "password" }` for an
     *    RDS-managed secret).
     */
    readonly keys: string | { [kubernetesKey: string]: string };
}

/**
 * The result of {@link syncSecretsManagerSecrets}: Helm-style volume and mount entries for
 * every pod that must mount the SecretProviderClass (the CSI driver only creates the
 * Kubernetes Secrets once a pod mounts it).
 */
export interface SyncedSecrets {
    readonly secretProviderClass: SecretProviderClass;
    readonly volume: Values;
    readonly volumeMount: Values;
}

/**
 * Syncs Secrets Manager secrets into Kubernetes Secrets through a SecretProviderClass, so a
 * chart can reference ordinary Kubernetes Secrets while the values never appear in the
 * CloudFormation template. Requires `SecretsStoreAddOn`.
 *
 * Mount the returned volume into every pod that reads the synced Secrets: the CSI driver
 * creates and refreshes the Kubernetes Secrets while a pod mounts the volume. Pods that read
 * them as environment variables start once the first mount has synced them.
 *
 * @param access the mounting pods' IRSA service account, or their Pod Identity roles
 * @param name SecretProviderClass name (unique in the namespace); also the volume name
 */
export function syncSecretsManagerSecrets(clusterInfo: ClusterInfo, access: ServiceAccount | PodIdentitySecretAccess,
    name: string, secrets: SyncedSecretsManagerSecret[]): SyncedSecrets {
    const csiSecrets: CsiSecretProps[] = secrets.map(secret => {
        const alias = secret.kubernetesSecretName;
        const lookup = new LookupSecretsManagerSecretByName(secret.secretsManagerName, `${name}-${alias}-lookup`);
        if (typeof secret.keys === "string") {
            return {
                secretProvider: lookup,
                kubernetesSecret: {
                    secretName: secret.kubernetesSecretName,
                    secretAlias: alias,
                    data: [{ objectName: alias, key: secret.keys }],
                },
            };
        }
        const fields = Object.entries(secret.keys);
        return {
            secretProvider: lookup,
            jmesPath: fields.map(([key, path]) => ({ path, objectAlias: `${alias}-${key}` })),
            kubernetesSecret: {
                secretName: secret.kubernetesSecretName,
                secretAlias: alias,
                data: fields.map(([key]) => ({ objectName: `${alias}-${key}`, key })),
            },
        };
    });

    const secretProviderClass = new SecretProviderClass(clusterInfo, access, name, ...csiSecrets);
    const mounts = secretProviderClass.getVolumeMounts(name, `/mnt/secrets-store/${name}`);
    return {
        secretProviderClass,
        volume: mounts.volumes[0],
        volumeMount: mounts.volumeMounts[0],
    };
}
