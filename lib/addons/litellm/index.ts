import { Stack } from "aws-cdk-lib";
import { CfnPodIdentityAssociation, ICluster } from "aws-cdk-lib/aws-eks";
import * as iam from "aws-cdk-lib/aws-iam";
import { Construct } from "constructs";
import { merge } from "ts-deepmerge";
import { ClusterInfo, Values } from "../../spi";
import { createNamespace, supportsALL } from "../../utils";
import { HelmAddOn, HelmAddOnProps, HelmAddOnUserProps } from "../helm-addon";
import { SyncedSecretsManagerSecret, syncSecretsManagerSecrets } from "../secrets-store/synced-secrets";

/**
 * How the LiteLLM chart lays out its workloads.
 */
export enum LiteLLMLayout {
  /**
   * Upstream default: the gateway (LLM data plane, port 4000), backend (management API,
   * port 4001) and UI (port 3000) run as separate Deployments that scale independently.
   */
  COMPONENTIZED = "componentized",
  /** One Deployment running the full proxy (gateway, management API and Admin UI). */
  MONOLITH = "monolith",
}

/**
 * RDS IAM database authentication. The pods get short-lived IAM tokens through EKS Pod
 * Identity instead of a database password.
 */
export interface LiteLLMRdsIamAuthProps {
  /**
   * The DB instance or cluster resource ID (`db-…` or `cluster-…`), used to scope
   * `rds-db:connect`.
   */
  readonly dbiResourceId: string;
  /**
   * Database user the pods connect as. It must match the username in
   * {@link LiteLLMDatabaseProps.credentialsSecretName} and have the `rds_iam` role.
   */
  readonly dbUser: string;
}

/**
 * The PostgreSQL database LiteLLM stores keys, teams and spend in. The chart bundles no
 * database: point it at your own, e.g. Amazon RDS or Aurora PostgreSQL.
 */
export interface LiteLLMDatabaseProps {
  /** Writer host. Leave unset when the host or a full URL comes from the secret. */
  readonly host?: string;
  /** @default 5432 */
  readonly port?: number;
  /** Database name. Required unless {@link urlKey} is used. */
  readonly dbname?: string;
  /** Optional Postgres schema. */
  readonly schema?: string;
  /** libpq `sslmode`, e.g. `require` or `verify-full`. */
  readonly sslMode?: string;
  /**
   * Existing AWS Secrets Manager secret (name or partial ARN) with the database credentials as
   * JSON, e.g. the RDS-managed master secret (`{"username": …, "password": …}`). It is synced
   * into the Kubernetes Secret `<release>-db-credentials` by the Secrets Store CSI driver, so
   * the values never appear in the CloudFormation template. With {@link iamAuth}, only the
   * username is read.
   */
  readonly credentialsSecretName: string;
  /** JSON field (JMESPath) holding the username. @default "username" */
  readonly usernameKey?: string;
  /** JSON field (JMESPath) holding the password. @default "password" */
  readonly passwordKey?: string;
  /** JSON field holding the writer host, instead of {@link host} (e.g. `host` in an RDS-managed secret). */
  readonly hostKey?: string;
  /** JSON field holding a complete writer URL. Can't be combined with the other connection fields. */
  readonly urlKey?: string;
  /** Use RDS IAM authentication instead of a password. */
  readonly iamAuth?: LiteLLMRdsIamAuthProps;
}

/**
 * Optional Redis for multi-replica rate limiting, spend coordination and caching. The chart
 * bundles no Redis: point it at your own, e.g. Amazon ElastiCache.
 */
export interface LiteLLMRedisProps {
  readonly host?: string;
  /** @default 6379 */
  readonly port?: number;
  readonly ssl?: boolean;
  readonly cluster?: boolean;
  /**
   * Existing Kubernetes Secret holding the Redis password (and optionally host or URL).
   * Omit for auth-less Redis.
   */
  readonly passwordSecretName?: string;
  /** @default "password" */
  readonly passwordKey?: string;
  readonly hostKey?: string;
  readonly urlKey?: string;
}

/**
 * Amazon Bedrock access for the gateway pods, through EKS Pod Identity.
 */
export interface LiteLLMBedrockProps {
  /**
   * Model and inference-profile ARNs the gateway may invoke.
   * @default all foundation models (`arn:<partition>:bedrock:*::foundation-model/*`) and
   * this account's inference profiles
   */
  readonly resourceArns?: string[];
}

/**
 * User provided options for the LiteLLM addon.
 */
export interface LiteLLMAddOnProps extends HelmAddOnUserProps {
  /**
   * Create the namespace via CDK.
   * @default true
   */
  createNamespace?: boolean;

  /** @default LiteLLMLayout.COMPONENTIZED */
  layout?: LiteLLMLayout;

  /** PostgreSQL connection. Required: the chart can't run without a database. */
  database?: LiteLLMDatabaseProps;

  /** Optional Redis connection. */
  redis?: LiteLLMRedisProps;

  /**
   * Existing AWS Secrets Manager secret (plain string) holding the proxy master key. It is
   * synced into the Kubernetes Secret `<release>-master-key` by the Secrets Store CSI driver.
   * When unset, the chart generates a key in-cluster (kept across upgrades). A literal master
   * key is intentionally not supported: it would land in the CloudFormation template.
   */
  masterKeySecretName?: string;

  /**
   * Existing Kubernetes Secrets whose keys are exported as environment variables into the
   * gateway (`gateway.envSecrets`), e.g. provider API keys referenced in the proxy config as
   * `os.environ/<VAR>`. For Bedrock, prefer {@link bedrock}, which needs no keys.
   */
  environmentSecrets?: string[];

  /**
   * LiteLLM proxy config (`gateway.config.proxy_config`): `model_list`, `router_settings`,
   * `litellm_settings`, and so on. Reference credentials as `os.environ/<VAR>`, never inline.
   */
  proxyConfig?: Values;

  /**
   * Grant the gateway pods Amazon Bedrock invoke permissions through EKS Pod Identity.
   * Set to `true` for the default scope, or pass explicit ARNs.
   */
  bedrock?: boolean | LiteLLMBedrockProps;
}

const defaultProps: HelmAddOnProps & LiteLLMAddOnProps = {
  name: "litellm",
  namespace: "litellm",
  chart: "litellm",
  version: "1.112.0",
  release: "litellm",
  repository: "oci://ghcr.io/berriai/litellm/chart/litellm",
  createNamespace: true,
  layout: LiteLLMLayout.COMPONENTIZED,
  values: {},
};

/**
 * LiteLLM addon.
 *
 * Installs the LiteLLM proxy from its current chart (`oci://ghcr.io/berriai/litellm/chart/litellm`).
 * LiteLLM is an OpenAI-compatible gateway in front of 100+ model providers (Bedrock first-class),
 * with virtual keys, budgets and spend tracking. It is the "provider gateway" that routes an
 * agent's OpenAI-style calls out to providers, alongside the on-cluster serving path
 * ({@link KServeAddOn} / {@link VllmAddOn}).
 *
 * - **Database (required):** the chart bundles no PostgreSQL. Supply {@link LiteLLMAddOnProps.database}
 *   with a Secrets Manager secret holding the credentials (e.g. the RDS-managed secret), or use
 *   RDS IAM auth. Prisma migrations run in a pre-install/upgrade Job.
 * - **Secrets:** the database credentials and optional master key come from AWS Secrets
 *   Manager and are synced into Kubernetes Secrets by the Secrets Store CSI driver, so no
 *   secret value appears in the CloudFormation template. Requires `SecretsStoreAddOn`.
 * - **AWS access:** every LiteLLM pod that reads secrets (gateway, backend, migration Job) runs
 *   as a CDK-created service account bound to an IAM role through EKS Pod Identity (needs
 *   `EksPodIdentityAgentAddOn`, built in on Auto Mode). {@link LiteLLMAddOnProps.bedrock} and
 *   `database.iamAuth` add Bedrock invoke and `rds-db:connect` to those roles.
 * - **Exposure:** Services are ClusterIP and the Ingress is off. Add an Ingress or Gateway
 *   yourself, with authentication in front of the management API and UI.
 *
 * @see https://github.com/BerriAI/litellm/tree/main/deploy/helm/litellm
 */
@supportsALL
export class LiteLLMAddOn extends HelmAddOn {

  readonly options: LiteLLMAddOnProps;

  constructor(props?: LiteLLMAddOnProps) {
    super({ ...defaultProps, ...props });
    this.options = this.props as LiteLLMAddOnProps;
  }

  deploy(clusterInfo: ClusterInfo): Promise<Construct> {
    const cluster = clusterInfo.cluster;
    const db = this.options.database;
    if (!db) {
      throw new Error("LiteLLMAddOn: `database` is required. The litellm chart bundles no PostgreSQL; "
        + "point it at your own (e.g. Amazon RDS) with credentials in AWS Secrets Manager.");
    }
    if (db.iamAuth && (db.urlKey || db.passwordKey)) {
      throw new Error("LiteLLMAddOn: `database.iamAuth` can't be combined with `urlKey` or `passwordKey`; "
        + "IAM auth mints the password from the pod's IAM role.");
    }
    const raw = this.props.values ?? {};
    if (raw.masterKey?.value !== undefined || raw.masterkey !== undefined) {
      throw new Error("LiteLLMAddOn: a literal master key would be stored in the CloudFormation template. "
        + "Use `masterKeySecretName` with an AWS Secrets Manager secret, or let the chart generate one.");
    }
    if (!clusterInfo.autoMode && !clusterInfo.getScheduledAddOn("EksPodIdentityAgentAddOn")) {
      throw new Error("LiteLLMAddOn: LiteLLM pods read their secrets (and Bedrock/RDS access) through "
        + "EKS Pod Identity; add EksPodIdentityAgentAddOn to the blueprint.");
    }

    const monolith = this.options.layout === LiteLLMLayout.MONOLITH;
    const namespace = this.options.namespace!;
    const release = this.options.release!;
    const gatewaySa = `${release}-gateway`;
    const backendSa = `${release}-backend`;
    const dbSecret = `${release}-db-credentials`;
    const masterKeySecret = `${release}-master-key`;

    const ns = this.options.createNamespace === true ? createNamespace(namespace, cluster) : undefined;

    // Service accounts are created by CDK, not the chart: the migration Job is a pre-install
    // hook and runs before any chart resource exists.
    const roles: iam.Role[] = [];
    const prerequisites: Construct[] = [];
    const gatewayRole = this.podIdentity(cluster, "gateway", namespace, gatewaySa, ns, roles, prerequisites);
    if (this.options.bedrock) {
      gatewayRole.addToPrincipalPolicy(this.bedrockStatement(cluster, this.options.bedrock));
    }
    if (db.iamAuth) {
      gatewayRole.addToPrincipalPolicy(this.rdsConnectStatement(cluster, db.iamAuth));
    }
    if (!monolith) {
      const backendRole = this.podIdentity(cluster, "backend", namespace, backendSa, ns, roles, prerequisites);
      if (db.iamAuth) {
        backendRole.addToPrincipalPolicy(this.rdsConnectStatement(cluster, db.iamAuth));
      }
    }

    // Sync the Secrets Manager secrets into Kubernetes Secrets the chart references.
    const synced: SyncedSecretsManagerSecret[] = [{
      secretsManagerName: db.credentialsSecretName,
      kubernetesSecretName: dbSecret,
      keys: this.dbSecretKeys(db),
    }];
    if (this.options.masterKeySecretName) {
      synced.push({ secretsManagerName: this.options.masterKeySecretName, kubernetesSecretName: masterKeySecret, keys: "master-key" });
    }
    const secrets = syncSecretsManagerSecrets(clusterInfo,
      { roles, namespace, dependsOn: prerequisites }, `${release}-secrets`, synced);
    const mounts = { volumes: [secrets.volume], volumeMounts: [secrets.volumeMount] };
    const awsEnv = db.iamAuth || this.options.bedrock ? [{ name: "AWS_REGION", value: Stack.of(cluster).region }] : [];

    let values: Values = {
      monolith: { enabled: monolith },
      masterKey: this.options.masterKeySecretName
        ? { secretName: masterKeySecret, secretKey: "master-key", generate: false }
        : { secretName: "", generate: true },
      database: { writer: this.writerValues(db, dbSecret) },
      serviceAccounts: {
        gateway: { create: false, name: gatewaySa },
        ...(monolith ? {} : { backend: { create: false, name: backendSa } }),
      },
      gateway: {
        ...mounts,
        ...(awsEnv.length ? { extraEnv: awsEnv } : {}),
        ...(this.options.environmentSecrets?.length ? { envSecrets: this.options.environmentSecrets } : {}),
        ...(this.options.proxyConfig ? { config: { proxy_config: this.options.proxyConfig } } : {}),
      },
      // The Job connects to the database too; it reuses the gateway account and mount.
      migrationJob: {
        serviceAccountName: gatewaySa,
        ...mounts,
        ...(db.iamAuth ? { extraEnv: awsEnv } : {}),
      },
      ...(monolith ? {} : { backend: { ...mounts, ...(db.iamAuth ? { extraEnv: awsEnv } : {}) } }),
    };
    if (this.options.redis) {
      values.redis = this.redisValues(this.options.redis);
    }
    values = merge(values, raw);

    const chart = this.addHelmChart(clusterInfo, values, false, true);
    prerequisites.forEach(p => chart.node.addDependency(p));
    secrets.secretProviderClass.addDependent(chart);
    return Promise.resolve(chart);
  }

  /** Maps the Kubernetes Secret keys the chart reads to the JSON fields of the credentials secret. */
  private dbSecretKeys(db: LiteLLMDatabaseProps): { [key: string]: string } {
    if (db.urlKey) {
      return { url: db.urlKey };
    }
    return {
      username: db.usernameKey ?? "username",
      ...(db.iamAuth ? {} : { password: db.passwordKey ?? "password" }),
      ...(db.hostKey ? { host: db.hostKey } : {}),
    };
  }

  private writerValues(db: LiteLLMDatabaseProps, secretName: string): Values {
    if (db.urlKey) {
      return { passwordSecret: { name: secretName, urlKey: "url" } };
    }
    return {
      ...(db.host ? { host: db.host } : {}),
      port: db.port ?? 5432,
      ...(db.dbname ? { dbname: db.dbname } : {}),
      ...(db.schema ? { schema: db.schema } : {}),
      ...(db.sslMode ? { sslMode: db.sslMode } : {}),
      useIAMAuth: !!db.iamAuth,
      passwordSecret: {
        name: secretName,
        usernameKey: "username",
        passwordKey: "password",
        ...(db.hostKey ? { hostKey: "host" } : {}),
      },
    };
  }

  private redisValues(redis: LiteLLMRedisProps): Values {
    const passwordSecret: Values = { name: redis.passwordSecretName ?? "" };
    if (redis.passwordKey) { passwordSecret.passwordKey = redis.passwordKey; }
    if (redis.hostKey) { passwordSecret.hostKey = redis.hostKey; }
    if (redis.urlKey) { passwordSecret.urlKey = redis.urlKey; }
    return {
      ...(redis.host ? { host: redis.host } : {}),
      ...(redis.port ? { port: redis.port } : {}),
      ...(redis.ssl !== undefined ? { ssl: redis.ssl } : {}),
      ...(redis.cluster !== undefined ? { cluster: redis.cluster } : {}),
      passwordSecret,
    };
  }

  private bedrockStatement(scope: Construct, bedrock: boolean | LiteLLMBedrockProps): iam.PolicyStatement {
    const stack = Stack.of(scope);
    const resources = (typeof bedrock === "object" && bedrock.resourceArns?.length)
      ? bedrock.resourceArns
      : [
        `arn:${stack.partition}:bedrock:*::foundation-model/*`,
        `arn:${stack.partition}:bedrock:*:${stack.account}:inference-profile/*`,
      ];
    return new iam.PolicyStatement({
      sid: "BedrockInvoke",
      actions: ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
      resources,
    });
  }

  private rdsConnectStatement(scope: Construct, iamAuth: LiteLLMRdsIamAuthProps): iam.PolicyStatement {
    const stack = Stack.of(scope);
    return new iam.PolicyStatement({
      sid: "RdsIamConnect",
      actions: ["rds-db:connect"],
      resources: [`arn:${stack.partition}:rds-db:${stack.region}:${stack.account}:dbuser:${iamAuth.dbiResourceId}/${iamAuth.dbUser}`],
    });
  }

  /**
   * Creates a service account (as a manifest, so it exists before the chart's pre-install
   * hook) and an IAM role bound to it through EKS Pod Identity.
   */
  private podIdentity(cluster: ICluster, component: string, namespace: string, serviceAccount: string,
    ns: Construct | undefined, roles: iam.Role[], prerequisites: Construct[]): iam.Role {
    const role = new iam.Role(cluster, `litellm-${component}-role`, {
      assumedBy: new iam.SessionTagsPrincipal(new iam.ServicePrincipal("pods.eks.amazonaws.com")),
    });
    const sa = cluster.addManifest(`litellm-${component}-sa`, {
      apiVersion: "v1",
      kind: "ServiceAccount",
      metadata: { name: serviceAccount, namespace, labels: { "app.kubernetes.io/name": "litellm" } },
    });
    const association = new CfnPodIdentityAssociation(cluster, `litellm-${component}-pod-identity`, {
      clusterName: cluster.clusterName,
      namespace,
      serviceAccount,
      roleArn: role.roleArn,
    });
    if (ns) {
      sa.node.addDependency(ns);
      association.node.addDependency(ns);
    }
    roles.push(role);
    prerequisites.push(sa, association);
    return role;
  }
}
