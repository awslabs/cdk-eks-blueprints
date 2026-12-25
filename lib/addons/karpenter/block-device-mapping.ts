import { BlockDeviceMapping } from '../../spi';

export function renderBlockDeviceMapping(mapping: BlockDeviceMapping): BlockDeviceMapping {
    if (mapping.ebs?.kmsKeyId === undefined) {
        return mapping;
    }

    const { kmsKeyId, ...ebs } = mapping.ebs;
    return { ...mapping, ebs: { ...ebs, kmsKeyID: ebs.kmsKeyID ?? kmsKeyId } };
}
