import * as semver from "semver";
import { z } from "zod";
import { ClusterInfo, Values } from "../../spi";
import * as utils from "../../utils";

/**
 * Minimum Karpenter version that supports dynamic (scale-from-zero) provisioning for
 * Dynamic Resource Allocation (DRA) workloads on AWS.
 * @see https://karpenter.sh/docs/tasks/dra/
 */
export const MIN_KARPENTER_DRA_VERSION = "1.15.0";

/**
 * Minimum Kubernetes version for Karpenter DRA provisioning.
 */
export const MIN_KARPENTER_DRA_K8S_VERSION = "1.34.0";

/**
 * Minimum Kubernetes version for NVIDIA GPU time-slicing (consumable capacity) with Karpenter.
 */
export const MIN_KARPENTER_CONSUMABLE_CAPACITY_K8S_VERSION = "1.36.0";

/**
 * EC2NodeClass annotation that declares how many NVIDIA consumable-capacity shares each GPU
 * exposes, so Karpenter can simulate time-sliced GPUs before a node exists.
 */
export const NVIDIA_CONSUMABLE_CAPACITY_ANNOTATION = "karpenter.k8s.aws/nvidia-consumable-capacity";

/**
 * Typed configuration for Karpenter's DRA dynamic provisioning (Alpha, Karpenter >= 1.15).
 *
 * Karpenter ships built-in per-instance-type device templates for the drivers enabled here,
 * so it can scale up from zero for pods that request devices via ResourceClaims.
 * NodePools and EC2NodeClasses need no DRA-specific fields.
 *
 * Only NVIDIA GPU (`gpu.nvidia.com`, whole GPUs) and EFA via DRANET (`dra.net`) are supported.
 * Neuron, MIG (`mig.nvidia.com`), ComputeDomains (`compute-domain.nvidia.com`) and custom
 * drivers still require static capacity.
 *
 * @see https://karpenter.sh/docs/tasks/dra/
 */
export interface KarpenterDraProps {
    /**
     * Enable dynamic provisioning for the NVIDIA GPU DRA driver
     * (`settings.awsFeatureGates.draNVIDIAGPU`). The NVIDIA DRA driver (`gpu.nvidia.com`) must
     * run on the provisioned nodes.
     * @default false
     */
    nvidiaGpu?: boolean;

    /**
     * Enable dynamic provisioning for the EFA DRA driver (DRANET)
     * (`settings.awsFeatureGates.draEFA`). DRANET (`dra.net`) must run on the provisioned
     * nodes. Leave the EC2NodeClass `networkInterfaces` unset.
     * @default false
     */
    efa?: boolean;

    /**
     * NVIDIA GPU time-slicing: value of the `karpenter.k8s.aws/nvidia-consumable-capacity`
     * annotation on the default EC2NodeClass — `"disabled"`, `"memory"`, `"unlimited"`, or a
     * whole number (1 or more) of shares per GPU. Other values fail synth: Karpenter would
     * reject them and mark the EC2NodeClass not ready. Must match the NVIDIA driver's `consumableShares` setting.
     * Requires `nvidiaGpu`, Kubernetes 1.36+, and an `ec2NodeClassSpec`.
     */
    nvidiaConsumableCapacity?: "disabled" | "memory" | "unlimited" | number;
}

const CONSUMABLE_CAPACITY_MODES = ["disabled", "memory", "unlimited"];

/**
 * Karpenter accepts "disabled", "memory", "unlimited" or an integer >= 1 for the
 * consumable-capacity annotation (`ParseConsumableCapacity`); anything else makes the
 * EC2NodeClass fail validation, so reject it at synth.
 */
export class ConsumableCapacityConstraint implements utils.Constraint {
    validate(key: string, value: any, _identifier: string) {
        if (value === undefined) {
            return;
        }
        z.any().refine(
            v => CONSUMABLE_CAPACITY_MODES.includes(v) || (Number.isInteger(v) && v >= 1),
            { message: `${key} must be "disabled", "memory", "unlimited", or a whole number of 1 or more.` }
        ).parse(value);
    }
}

/**
 * Constraints for {@link KarpenterDraProps}.
 */
export class KarpenterDraPropsConstraints implements utils.ConstraintsType<KarpenterDraProps> {
    nvidiaConsumableCapacity = new ConsumableCapacityConstraint();
}

/**
 * DRA drivers Karpenter can provision for.
 */
export enum KarpenterDraDriver {
    NVIDIA_GPU = "nvidia-gpu",
    EFA = "efa",
}

/**
 * The effective Karpenter DRA configuration recorded for a cluster.
 */
export interface KarpenterDraState {
    readonly version: string;
    readonly nvidiaGpu: boolean;
    readonly efa: boolean;
}

const registry = new WeakMap<ClusterInfo, KarpenterDraState>();

/**
 * Records the effective Karpenter DRA configuration for a cluster. Called by KarpenterV1AddOn.
 * @internal
 */
export function setKarpenterDraState(clusterInfo: ClusterInfo, state: KarpenterDraState): void {
    registry.set(clusterInfo, state);
}

/**
 * Returns the effective Karpenter DRA configuration for a cluster, or undefined if
 * KarpenterV1AddOn has not been deployed on it.
 */
export function getKarpenterDraState(clusterInfo: ClusterInfo): KarpenterDraState | undefined {
    return registry.get(clusterInfo);
}

/**
 * Resolves which DRA feature gates are effectively on, combining the typed `dra` props with
 * any raw `settings.enableDRA` / `settings.awsFeatureGates.*` Helm values. `settings.enableDRA`
 * turns on every AWS DRA gate.
 */
export function resolveKarpenterDraGates(dra: KarpenterDraProps | undefined, values: Values): { nvidiaGpu: boolean; efa: boolean } {
    const settings = values?.settings ?? {};
    const umbrella = settings.enableDRA === true;
    return {
        nvidiaGpu: umbrella || settings.awsFeatureGates?.draNVIDIAGPU === true || dra?.nvidiaGpu === true,
        efa: umbrella || settings.awsFeatureGates?.draEFA === true || dra?.efa === true,
    };
}

/**
 * Returns a warning when a DRA driver's workloads will NOT be dynamically provisioned by the
 * Karpenter scheduled on this cluster, or undefined when Karpenter covers the driver dynamically
 * or Karpenter is not installed. Intended to be called from `postDeploy` so that it is
 * independent of addon ordering.
 */
export function karpenterDraCoverageWarning(clusterInfo: ClusterInfo, driver: KarpenterDraDriver): string | undefined {
    const v1 = clusterInfo.getProvisionedAddOn("KarpenterV1AddOn") ?? clusterInfo.getScheduledAddOn("KarpenterV1AddOn");
    if (!v1) {
        return undefined;
    }

    const staticOnly = "Karpenter will only bind these pods to existing (static) capacity; it cannot scale up "
        + "from zero for ResourceClaim-only pods. Provision capacity via static Karpenter NodePools or managed "
        + "node groups, or use the device plugin for dynamic Karpenter.";

    const state = getKarpenterDraState(clusterInfo);
    const gate = driver === KarpenterDraDriver.NVIDIA_GPU ? "nvidiaGpu" : "efa";
    if (state && state[gate] && semver.gte(semver.coerce(state.version)!, MIN_KARPENTER_DRA_VERSION)) {
        return undefined;
    }

    const name = driver === KarpenterDraDriver.NVIDIA_GPU ? "NVIDIA GPU" : "EFA";
    return `Karpenter is scheduled without dynamic DRA provisioning for the ${name} driver. ${staticOnly} `
        + `To enable scale-from-zero, use KarpenterV1AddOn version >= ${MIN_KARPENTER_DRA_VERSION} with `
        + `\`dra: { ${gate}: true }\` (Alpha).`;
}
