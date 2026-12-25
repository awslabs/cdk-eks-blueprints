// gateway-api-crds-stack.ts
import { CustomResource, NestedStack, NestedStackProps, RemovalPolicy } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { ICluster, KubernetesManifest } from 'aws-cdk-lib/aws-eks';
import * as semver from 'semver';
import { loadExternalYaml } from '../../utils';
import { userLog } from '../../utils/log-utils';
import { ClusterInfo, NestedStackBuilder } from '../../spi';
import { NestedStackAddOn, NestedStackAddOnProps } from '../nested-stack';

/**
 * Gateway API release installed by default. v1.6 graduates TCPRoute, TLSRoute, UDPRoute and
 * ListenerSet to the standard channel at `gateway.networking.k8s.io/v1`.
 */
export const GATEWAY_API_VERSION = "v1.6.1";

export const GatewayCrdChannels = {
    STANDARD: `https://github.com/kubernetes-sigs/gateway-api/releases/download/${GATEWAY_API_VERSION}/standard-install.yaml`,
    EXPERIMENTAL: `https://github.com/kubernetes-sigs/gateway-api/releases/download/${GATEWAY_API_VERSION}/experimental-install.yaml`,
};

/**
 * Kubernetes caps the total size of an object's annotations at 256 KiB. The manifests are
 * applied with client-side `kubectl apply`, which stores the whole object as JSON in the
 * `kubectl.kubernetes.io/last-applied-configuration` annotation, so no manifest may be larger.
 */
const MAX_APPLIED_MANIFEST_BYTES = 262144;

export interface GatewayApiCrdsAddOnProps extends NestedStackProps {
    /**
     * URL of the Gateway API install bundle. Pinning a release other than the bundled
     * default skips the Kubernetes 1.31 check, since older releases have other requirements.
     * @default GatewayCrdChannels.STANDARD (Gateway API v1.6.1, standard channel)
     */
    gatewayApiCrdsUrl?: string;
    cluster?: ICluster;
    /**
     * Remove `description` text from the CRDs' OpenAPI schemas before adding them. The
     * manifests are inlined in the CloudFormation template, and the Gateway API v1.6 CRDs
     * are ~720 KB of JSON (~190 KB without descriptions) against the 1 MB template limit.
     * Validation is unaffected; only `kubectl explain` loses its field docs.
     *
     * Turning this off only works for bundles whose CRDs each stay under 256 KiB as JSON,
     * the `last-applied-configuration` annotation limit: the v1.6.1 standard channel fits,
     * but the experimental channel's HTTPRoute CRD (~292 KiB) does not. Synthesis fails
     * when a manifest is too large to apply.
     * @default true
     */
    stripSchemaDescriptions?: boolean;
    /**
     * What CloudFormation does with the Gateway API manifests (CRDs and the `safe-upgrades`
     * ValidatingAdmissionPolicy) when it deletes them: on rollback, when a newer bundle no
     * longer ships a CRD, when the addon is removed, or when the stack is deleted. Deleting a
     * CRD deletes every object of that kind in the cluster, and these CRDs are shared by
     * every Gateway API controller, so they are retained by default.
     * @default RemovalPolicy.RETAIN
     */
    removalPolicy?: RemovalPolicy;
}

const defaultProps: GatewayApiCrdsAddOnProps = {
    gatewayApiCrdsUrl: GatewayCrdChannels.STANDARD,
    stripSchemaDescriptions: true,
    removalPolicy: RemovalPolicy.RETAIN,
};

/**
 * Removes `description` from an OpenAPI v3 schema node and every nested schema. Only
 * schema positions are walked (`properties`, `items`, `allOf`, ...), so a field that is
 * literally named `description`, and literal values under `default`/`enum`/`example`,
 * are left alone.
 */
function stripSchema(schema: any): any {
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
        return schema;
    }
    const out: Record<string, any> = { ...schema };
    delete out.description;
    for (const key of ['properties', 'patternProperties', 'definitions']) {
        if (out[key] && typeof out[key] === 'object') {
            out[key] = Object.fromEntries(Object.entries(out[key]).map(([k, v]) => [k, stripSchema(v)]));
        }
    }
    for (const key of ['items', 'additionalProperties', 'not']) {
        if (out[key] !== undefined) {
            out[key] = Array.isArray(out[key]) ? out[key].map(stripSchema) : stripSchema(out[key]);
        }
    }
    for (const key of ['allOf', 'anyOf', 'oneOf']) {
        if (Array.isArray(out[key])) {
            out[key] = out[key].map(stripSchema);
        }
    }
    return out;
}

/**
 * Returns a copy of a CRD manifest with schema descriptions removed from every version.
 * Non-CRD manifests are returned unchanged.
 */
export function stripCrdSchemaDescriptions(manifest: Record<string, any>): Record<string, any> {
    if (manifest?.kind !== 'CustomResourceDefinition' || !Array.isArray(manifest.spec?.versions)) {
        return manifest;
    }
    return {
        ...manifest,
        spec: {
            ...manifest.spec,
            versions: manifest.spec.versions.map((version: any) => version?.schema?.openAPIV3Schema
                ? { ...version, schema: { ...version.schema, openAPIV3Schema: stripSchema(version.schema.openAPIV3Schema) } }
                : version),
        },
    };
}

export class GatewayApiCrdsStack extends NestedStack {
    public readonly manifestIds: string[] = [];

    constructor(scope: Construct, id: string, props?: GatewayApiCrdsAddOnProps) {
        super(scope, id, props);

        if (!props?.cluster) {
            throw new Error("GatewayApiCrdsStack: 'cluster' must be provided in props.");
        }

        const cluster = props.cluster;
        const url = props?.gatewayApiCrdsUrl ?? defaultProps.gatewayApiCrdsUrl;
        const strip = props?.stripSchemaDescriptions ?? defaultProps.stripSchemaDescriptions;
        const removalPolicy = props?.removalPolicy ?? defaultProps.removalPolicy!;

        try {
            const yamlDocuments = loadExternalYaml(url!)
                .filter((manifest: Record<string, any>) => manifest && manifest.metadata && manifest.metadata.name);

            yamlDocuments.forEach((manifest: Record<string, any>) => {
                // CRDs keep the original `sig-gateway-api-<name>` ID: changing it would make
                // CloudFormation replace (delete) the CRD and every Gateway API object with it.
                // Other kinds include the kind, since v1.5+ ships a ValidatingAdmissionPolicy
                // and its binding that share the name `safe-upgrades.gateway.networking.k8s.io`.
                const kind = manifest.kind as string | undefined;
                const manifestName = kind === undefined || kind === 'CustomResourceDefinition'
                    ? `sig-gateway-api-${manifest.metadata.name}`
                    : `sig-gateway-api-${kind.toLowerCase()}-${manifest.metadata.name}`;
                const body = strip ? stripCrdSchemaDescriptions(manifest) : manifest;
                const size = Buffer.byteLength(JSON.stringify(body));
                if (size > MAX_APPLIED_MANIFEST_BYTES) {
                    throw new Error(`GatewayApiCrdsAddOn: ${manifest.kind} ${manifest.metadata.name} is ${size} bytes as JSON, `
                        + `over the ${MAX_APPLIED_MANIFEST_BYTES}-byte limit on the last-applied-configuration annotation, `
                        + `so it can't be applied.`
                        + (strip ? "" : " Leave stripSchemaDescriptions on (the default) for this bundle."));
                }
                // Same construct path as cluster.addManifest (so logical IDs are unchanged), but
                // with overwrite: the first deploy uses `kubectl apply` instead of `create`, so
                // Gateway API CRDs that already exist (e.g. TLSRoute from the VPC Lattice
                // controller v1.x chart, or another installer) are adopted and upgraded
                // instead of failing with AlreadyExists.
                const resource = new KubernetesManifest(cluster as unknown as Construct, `manifest-${manifestName}`, {
                    cluster,
                    manifest: [body],
                    overwrite: true,
                });
                // Retained by default, so CloudFormation never runs `kubectl delete` on a CRD,
                // which would delete every object of that kind: not on a rollback (including
                // CRDs adopted in the same update), not when a newer bundle drops a CRD, and
                // not when the addon or stack is removed.
                (resource.node.defaultChild as CustomResource).applyRemovalPolicy(removalPolicy);
                return resource;
            });

        } catch (error) {
            console.error('Error reading or parsing YAML file:', error);
            throw error;
        }
    }
}

export class GatewayApiCrdsBuilder implements NestedStackBuilder {
    readonly options: GatewayApiCrdsAddOnProps;

    constructor(private readonly props?: GatewayApiCrdsAddOnProps) { 
        this.options = this.props as GatewayApiCrdsAddOnProps;
    }

    build(scope: Construct, id: string, nestedStackProps?: NestedStackProps): NestedStack {
        return new GatewayApiCrdsStack(scope, id, {
            ...this.props,
            ...nestedStackProps
        });
    }
}

export class GatewayApiCrdsAddOn extends NestedStackAddOn {
    private readonly options?: GatewayApiCrdsAddOnProps;

    constructor(props?: GatewayApiCrdsAddOnProps) {
        super({
            id: 'GatewayApiCrdsAddOn',
            builder: new GatewayApiCrdsBuilder(),
            nestedStackProps: props
        } as NestedStackAddOnProps);
        this.options = props;
    }

    // Override the deploy method to inject cluster into props
    override deploy(clusterInfo: ClusterInfo): void | Promise<Construct> {
        const cluster = clusterInfo.cluster; // Access cluster from clusterInfo

        if (!cluster) {
            throw new Error("Cluster is required for deployment.");
        }

        // The bundled Gateway API v1.6.1 CRDs use CEL rules that need Kubernetes 1.31+. A pinned
        // gatewayApiCrdsUrl is the user's own choice of release, so it isn't checked.
        const url = this.options?.gatewayApiCrdsUrl ?? defaultProps.gatewayApiCrdsUrl!;
        const bundled = Object.values(GatewayCrdChannels).includes(url);
        const version = clusterInfo.version?.version;
        const coerced = version && version !== "auto" ? semver.coerce(version) : null;
        if (bundled && coerced && semver.lt(coerced, "1.31.0")) {
            userLog.warn(`GatewayApiCrdsAddOn: Gateway API ${GATEWAY_API_VERSION} CRDs need Kubernetes 1.31 or later, `
                + `but the cluster is ${version}. Pin an older release with \`gatewayApiCrdsUrl\`.`);
        }

        const updatedProps: GatewayApiCrdsAddOnProps = {
            ...this.options, 
            cluster,             
        };

        // Get the builder for creating the stack
        const builder = new GatewayApiCrdsBuilder(updatedProps);
        const stack = cluster.stack;

        return Promise.resolve(builder.build(stack, 'gateway-api-crds-stack', updatedProps));
    }
}
