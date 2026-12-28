import * as cdk from "aws-cdk-lib";
import { ClusterInfo, Values } from "../../spi";
import { loadExternalYaml } from "../../utils/yaml-utils";
import { Construct } from "constructs";
import { SecretsStoreAddOnProps } from ".";
import { merge } from "ts-deepmerge";
import { HelmAddOn } from "../helm-addon";


export class CsiDriverProviderAws {

  constructor(private props: SecretsStoreAddOnProps) {}

  deploy(clusterInfo: ClusterInfo): Construct {
    const cluster = clusterInfo.cluster;

    // ASCP authenticates with tokens the CSI driver requests for the mounting pod's service
    // account: `sts.amazonaws.com` for IRSA and `pods.eks.amazonaws.com` for EKS Pod Identity.
    const defaultTokenRequests = [
      { audience: 'sts.amazonaws.com' },
      { audience: 'pods.eks.amazonaws.com' },
    ];

    let values: Values = {
      grpcSupportedProviders: 'aws',
    };

    if (typeof(this.props.rotationPollInterval) === 'string') {
      values.enableSecretRotation = 'true';
      values.rotationPollInterval = this.props.rotationPollInterval;
    }

    if (this.props.syncSecrets === true) {
      values.syncSecret = {
        enabled: 'true'
      };
    }

    values = merge(values, this.props.values ?? {});
    // Add the default audiences the user didn't set. (A deep merge would concatenate the
    // arrays, and the API server rejects a CSIDriver with duplicate audiences.)
    const userTokenRequests: { audience: string }[] = this.props.values?.tokenRequests ?? [];
    values.tokenRequests = [
      ...userTokenRequests,
      ...defaultTokenRequests.filter(d => !userTokenRequests.some(u => u.audience === d.audience)),
    ];
    
    const helmChartOptions = {
        chart: this.props.chart!,
        repository: this.props.repository!,
        namespace: this.props.namespace!,
        release: this.props.release,
        version: this.props.version,
        wait: true,
        timeout: cdk.Duration.minutes(15),
        values,
      };

    HelmAddOn.validateVersion({
        chart: helmChartOptions.chart,
        repository: helmChartOptions.repository,
        version: helmChartOptions.version!
    });

    const manifestUrl = this.props.ascpUrl!;
    const manifest: Record<string, any>[] = loadExternalYaml(manifestUrl);
    const secretProviderManifest = clusterInfo.cluster.addManifest('SecretsStoreCsiDriverProviderAws', ...manifest);

    // Roll the driver after ASCP. The driver keeps its provider connection until it restarts,
    // and ASCP 1.0+ moved its socket from /etc/kubernetes/secrets-store-csi-providers to
    // /var/run/secrets-store-csi-providers. If the driver restarted first, mounts would keep
    // using the old socket until the driver restarted again.
    const secretStoreCSIDriverHelmChart = cluster.addHelmChart('SecretsStoreCSIDriver', helmChartOptions);
    secretStoreCSIDriverHelmChart.node.addDependency(secretProviderManifest);
    return secretStoreCSIDriverHelmChart;
  }
}