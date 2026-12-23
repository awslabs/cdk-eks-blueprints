import * as yamlUtils from '../lib/utils/yaml-utils';
import { userLog } from '../lib/utils/log-utils';
import { checkHelmChartVersion, listChartVersions } from '../lib/addons/helm-addon/helm-version-checker';
import * as blueprints from '../lib';

const chart = { chart: 'base', version: '1.0.0', repository: 'https://example.com/charts' };

describe('listChartVersions', () => {
    let loadSpy: jest.SpyInstance;
    let warnSpy: jest.SpyInstance;

    beforeEach(() => {
        loadSpy = jest.spyOn(yamlUtils, 'loadExternalYaml');
        warnSpy = jest.spyOn(userLog, 'warn').mockImplementation(() => undefined as any);
    });
    afterEach(() => {
        loadSpy.mockRestore();
        warnSpy.mockRestore();
    });

    test('lists release versions from the repository index', () => {
        loadSpy.mockReturnValue([{ entries: { base: [{ version: '1.2.0' }, { version: '1.3.0-rc.1' }, { version: '1.1.0' }] } }]);
        expect(listChartVersions(chart)).toEqual(['1.2.0', '1.1.0']);
        expect(loadSpy).toHaveBeenCalledWith('https://example.com/charts/index.yaml');
    });

    test('warns instead of throwing when the repository is unreachable', () => {
        loadSpy.mockImplementation(() => { throw new Error('Server responded with status code 403:\n<Error>...</Error>'); });
        expect(listChartVersions(chart)).toEqual([]);
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('status code 403:'));
        expect(warnSpy).toHaveBeenCalledWith(expect.not.stringContaining('<Error>'));
    });

    test('returns no versions when the chart is missing from the index', () => {
        loadSpy.mockReturnValue([{ entries: { other: [{ version: '1.0.0' }] } }]);
        expect(listChartVersions(chart)).toEqual([]);
    });

    test('checkHelmChartVersion reports not-latest when versions cannot be read', () => {
        loadSpy.mockImplementation(() => { throw new Error('getaddrinfo ENOTFOUND'); });
        expect(checkHelmChartVersion(chart)).toEqual({ allVersions: [], highestVersion: undefined, latestVersion: false });
    });
});

test.each([
    ['IstioBaseAddOn', () => new blueprints.IstioBaseAddOn()],
    ['IstioControlPlaneAddOn', () => new blueprints.IstioControlPlaneAddOn()],
    ['IstioIngressGatewayAddon', () => new blueprints.IstioIngressGatewayAddon()],
    ['IstioCniAddon', () => new blueprints.IstioCniAddon()],
])('%s installs from blob.istio.io', (_name, create) => {
    expect((create() as any).props.repository).toBe('https://blob.istio.io/istio-release/charts');
});
