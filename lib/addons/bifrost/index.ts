import { CfnPodIdentityAssociation } from "aws-cdk-lib/aws-eks";
import * as iam from "aws-cdk-lib/aws-iam";
import { Construct } from "constructs";
import { merge } from "ts-deepmerge";
import { ClusterInfo, Values } from "../../spi";
import { createNamespace, setPath, supportsALL } from "../../utils";
import { userLog } from "../../utils/log-utils";
import { HelmAddOn, HelmAddOnProps, HelmAddOnUserProps } from "../helm-addon";
import { SecretProviderClass } from "../secrets-store/csi-driver-provider-aws-secrets";
import { SyncedSecretsManagerSecret, syncSecretsManagerSecrets } from "../secrets-store/synced-secrets";

/**
 * User provided options for the Bifrost Helm chart.
 */
export interface BifrostAddOnProps extends HelmAddOnUserProps {
  /**
   * Create the namespace via CDK.
   * @default true
   */
  createNamespace?: boolean;

  /**
   * Bifrost container image tag. The chart ships **no default** for `image.tag`, so this is
   * required — the addon defaults it to the chart's `appVersion`. Maps to `image.tag`.
   * Bifrost v2 runs forward-only DB migrations: back up the config/log store before moving an
   * existing v1.x install to v2, and do not roll the image back afterwards.
   * @default "v2.4.0"
   */
  imageTag?: string;

  /**
   * Existing AWS Secrets Manager secret (plain string) holding the config encryption key.
   * Synced into the Kubernetes Secret `<release>-encryption-key` and injected as
   * `BIFROST_ENCRYPTION_KEY`; Bifrost uses it to encrypt sensitive data (e.g. provider keys)
   * in its store.
   */
  encryptionKeySecretName?: string;

  /**
   * Existing AWS Secrets Manager secret with the admin credentials as JSON
   * (`{"username": …, "password": …}`). Synced into the Kubernetes Secret
   * `<release>-admin-credentials` and enables Bifrost auth for the dashboard/management API and
   * inference (`bifrost.governance.authConfig`). Without it the chart default leaves auth
   * **disabled**: anything that can reach the ClusterIP Service can change providers, keys
   * and budgets.
   */
  adminCredentialsSecretName?: string;

  /** JSON field (JMESPath) holding the admin username. @default "username" */
  adminUsernameKey?: string;

  /** JSON field (JMESPath) holding the admin password. @default "password" */
  adminPasswordKey?: string;

  /**
   * Persistent-storage backend. `sqlite` (default) pins Bifrost to a single replica on an
   * RWO EBS volume; `postgres` enables HA with multiple replicas (supply connection details
   * via the raw `values` under `postgresql.external.*`). Maps to `storage.mode`.
   * @default "sqlite"
   */
  storageMode?: "sqlite" | "postgres";
}

/** Bifrost image tag matching the pinned chart's `appVersion`. */
const DEFAULT_IMAGE_TAG = "v2.4.0";

/**
 * Bifrost publishes its chart as an OCI artifact on GHCR.
 * @see https://github.com/maximhq/bifrost
 */
const defaultProps: HelmAddOnProps & BifrostAddOnProps = {
  name: "bifrost",
  namespace: "bifrost",
  chart: "bifrost",
  version: "2.1.51",
  release: "bifrost",
  repository: "oci://ghcr.io/maximhq/helm-charts/bifrost",
  createNamespace: true,
  imageTag: DEFAULT_IMAGE_TAG,
  storageMode: "sqlite",
  values: {},
};

/**
 * Maps the addon's typed props onto Helm chart values.
 */
function populateValues(options: BifrostAddOnProps): Values {
  const values: Values = options.values ?? {};

  // image.tag has no chart default — always set it.
  setPath(values, "image.tag", options.imageTag ?? DEFAULT_IMAGE_TAG);
  setPath(values, "storage.mode", options.storageMode ?? "sqlite");

  const release = options.release!;
  if (options.encryptionKeySecretName) {
    setPath(values, "bifrost.encryptionKeySecret.name", `${release}-encryption-key`);
    setPath(values, "bifrost.encryptionKeySecret.key", "encryption-key");
  }

  if (options.adminCredentialsSecretName) {
    setPath(values, "bifrost.governance.authConfig", {
      isEnabled: true,
      existingSecret: `${release}-admin-credentials`,
      usernameKey: "username",
      passwordKey: "password",
    });
  }

  return values;
}

/**
 * Bifrost addon.
 *
 * Installs Bifrost — a high-performance Go LLM gateway (OpenAI-compatible, 20+ providers
 * incl. Bedrock) with virtual keys, budgets, and MCP support. Like {@link LiteLLMAddOn} it is
 * a "provider gateway" that routes agent calls out to a provider; it is a lower-latency
 * alternative to LiteLLM and is self-contained (bundles its own optional Postgres / vector
 * store — no chart dependencies).
 *
 * Note: the chart has **no default `image.tag`** (installs fail without one), so this addon
 * pins one via {@link BifrostAddOnProps.imageTag}. Default `sqlite` storage limits Bifrost to a
 * single replica; use `postgres` (external RDS) for HA. No CRDs. The Service is `ClusterIP` and
 * the chart Ingress is off by default. Set {@link BifrostAddOnProps.adminCredentialsSecretName}
 * to enable auth and {@link BifrostAddOnProps.encryptionKeySecretName} to encrypt stored keys.
 * Both come from AWS Secrets Manager and are synced into Kubernetes Secrets by the Secrets
 * Store CSI driver, read through EKS Pod Identity (requires `SecretsStoreAddOn` and
 * `EksPodIdentityAgentAddOn`, built in on Auto Mode).
 *
 * @see https://github.com/maximhq/bifrost
 */
@supportsALL
export class BifrostAddOn extends HelmAddOn {

  readonly options: BifrostAddOnProps;

  constructor(props?: BifrostAddOnProps) {
    super({ ...defaultProps, ...props });
    this.options = this.props as BifrostAddOnProps;
  }

  deploy(clusterInfo: ClusterInfo): Promise<Construct> {
    const cluster = clusterInfo.cluster;
    const raw = this.props.values ?? {};
    if (!this.options.adminCredentialsSecretName && !raw.bifrost?.governance?.authConfig
      && !raw.bifrost?.authConfig) {
      userLog.warn("BifrostAddOn: auth is disabled (chart default). Set adminCredentialsSecretName "
        + "to protect the management API/dashboard and inference endpoints.");
    }
    if (!this.options.encryptionKeySecretName && !raw.bifrost?.encryptionKeySecret?.name) {
      userLog.warn("BifrostAddOn: no encryptionKeySecretName set — Bifrost will not encrypt sensitive "
        + "data (e.g. provider keys) in its config store.");
    }
    let values = populateValues(this.options);
    values = merge(values, this.props.values ?? {});

    const namespace = this.options.namespace!;
    const release = this.options.release!;
    const ns = this.options.createNamespace === true ? createNamespace(namespace, cluster) : undefined;
    const prerequisites: Construct[] = ns ? [ns] : [];

    const synced: SyncedSecretsManagerSecret[] = [];
    if (this.options.encryptionKeySecretName) {
      synced.push({ secretsManagerName: this.options.encryptionKeySecretName, kubernetesSecretName: `${release}-encryption-key`, keys: "encryption-key" });
    }
    if (this.options.adminCredentialsSecretName) {
      synced.push({
        secretsManagerName: this.options.adminCredentialsSecretName,
        kubernetesSecretName: `${release}-admin-credentials`,
        keys: { username: this.options.adminUsernameKey ?? "username", password: this.options.adminPasswordKey ?? "password" },
      });
    }

    let secretProviderClass: SecretProviderClass | undefined;
    if (synced.length > 0) {
      if (!clusterInfo.autoMode && !clusterInfo.getScheduledAddOn("EksPodIdentityAgentAddOn")) {
        throw new Error("BifrostAddOn: secrets from Secrets Manager are read through EKS Pod Identity; "
          + "add EksPodIdentityAgentAddOn to the blueprint.");
      }
      // The chart creates the service account (there are no hooks); bind a role to its name.
      const serviceAccount = release;
      const role = new iam.Role(cluster, "bifrost-role", {
        assumedBy: new iam.SessionTagsPrincipal(new iam.ServicePrincipal("pods.eks.amazonaws.com")),
      });
      const association = new CfnPodIdentityAssociation(cluster, "bifrost-pod-identity", {
        clusterName: cluster.clusterName, namespace, serviceAccount, roleArn: role.roleArn,
      });
      if (ns) { association.node.addDependency(ns); }
      prerequisites.push(association);

      const secrets = syncSecretsManagerSecrets(clusterInfo, { roles: [role], namespace, dependsOn: prerequisites },
        `${release}-secrets`, synced);
      secretProviderClass = secrets.secretProviderClass;
      values = merge(values, {
        serviceAccount: { create: true, name: serviceAccount },
        volumes: [secrets.volume],
        volumeMounts: [secrets.volumeMount],
      });
    }

    const chart = this.addHelmChart(clusterInfo, values);
    prerequisites.forEach(p => chart.node.addDependency(p));
    secretProviderClass?.addDependent(chart);
    return Promise.resolve(chart);
  }
}
