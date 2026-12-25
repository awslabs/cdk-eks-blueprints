import { merge } from "ts-deepmerge";
import { ClusterInfo } from "../../spi";
import { HelmAddOn, HelmAddOnUserProps } from "../helm-addon";
import { setPath, supportsX86 } from '../../utils';

/**
 * Configuration options for the add-on.
 * @deprecated
 */
export interface CalicoAddOnProps extends HelmAddOnUserProps {

    /**
     * Namespace where Calico will be installed
     * @default kube-system
     */
    namespace?: string;

    /**
     * Helm chart version to use to install.
     * @default 0.3.10
     */
    version?: string;

    /**
     * Values for the Helm chart.
     */
    values?: any;
}

/**
 * Defaults options for the add-on
 */
const defaultProps = {
    name: 'calico-addon',
    namespace: 'kube-system',
    version: '0.3.11',
    chart: "aws-calico",
    release: "blueprints-addon-calico",
    repository: "https://aws.github.io/eks-charts"
};

/**
 * @deprecated use CalicoOperator add-on instead
 */
@supportsX86
export class CalicoAddOn extends HelmAddOn {

    private options: CalicoAddOnProps;

    constructor(props?: CalicoAddOnProps) {
        super({...defaultProps, ...props });
        this.options = this.props;
    }

    deploy(clusterInfo: ClusterInfo): void {
        const values = this.options.values ?? {};
        const defaultValues = {};

        setPath(defaultValues, "calico.node.resources.requests.memory", "64Mi");
        setPath(defaultValues, "calico.node.resources.limits.memory", "100Mi");

        const merged = merge(defaultValues, values);

        this.addHelmChart(clusterInfo, merged);
    }
}
