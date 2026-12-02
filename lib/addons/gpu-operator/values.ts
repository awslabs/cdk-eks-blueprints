export interface ValuesSchema {
    ccManager?: {
        enabled?: boolean
        [k: string]: unknown
    }
    cdi?: {
        enabled?: boolean
        /** @deprecated Not present in the v26.7 chart values (CDI is enabled by default). */
        default?: boolean
        nriPluginEnabled?: boolean
        [k: string]: unknown
    }
    daemonsets?: {
        annotations?: {
            [k: string]: unknown
        }
        labels?: {
            [k: string]: unknown
        }
        [k: string]: unknown
    }
    driver?: {
        enabled?: boolean
        repository?: string
        manager?: {
            version?: string
            [k: string]: unknown
        }
        rdma?: {
            enabled?: boolean
            useHostMofed?: boolean
            [k: string]: unknown
        }
        startupProbe?: string
        usePrecompiled?: boolean
        version?: string
        [k: string]: unknown
    }
    kataManager?: {
        enabled?: boolean
        [k: string]: unknown
    }
    mig?: {
        strategy?: 'mixed' | 'single'
        [k: string]: unknown
    }
    migManager?: {
        enabled?: boolean
        [k: string]: unknown
    }
    nfd?: {
        enabled?: boolean
        nodefeaturerules?: boolean
        [k: string]: unknown
    },
    operator?: {
        /** @deprecated Not present in the v26.7 chart values. */
        defaultRuntime?: string
        labels?: {
            [k: string]: unknown
        }
    }
    /** @deprecated Removed from the chart; use `psa`. */
    psp?: {
        enabled?: boolean
        [k: string]: unknown
    }
    psa?: {
        enabled?: boolean
        [k: string]: unknown
    }
    toolkit?: {
        enabled?: boolean
        [k: string]: unknown

    }
    /**
     * ClusterPolicy CR — the device-plugin-based enablement stack. Enabled by
     * default (`deployCR: true`). Mutually exclusive with `gpuCluster`.
     */
    clusterPolicy?: {
        deployCR?: boolean
        [k: string]: unknown
    }
    /**
     * GPUCluster CR — the Dynamic Resource Allocation (DRA) enablement stack.
     * Disabled by default. Set `deployCR: true` (and `clusterPolicy.deployCR: false`)
     * to manage GPUs via DRA instead of the device plugin.
     */
    gpuCluster?: {
        deployCR?: boolean
        [k: string]: unknown
    }
    /**
     * NVIDIA DRA driver configuration, rendered only when `gpuCluster.deployCR` is true.
     */
    draDriver?: {
        version?: string
        featureGates?: { [key: string]: boolean }
        gpus?: {
            [k: string]: unknown
        }
        computeDomains?: {
            enabled?: boolean
            [k: string]: unknown
        }
        [k: string]: unknown
    }
    [k: string]: unknown
}