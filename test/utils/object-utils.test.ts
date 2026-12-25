import { ArgoApplication } from "../../lib/addons/argocd/application";
import { flattenPaths, getPath, mergePath, setPath } from "../../lib/utils/object-utils";

describe('Unit tests for object utils', () => {

    test("getPath reads a nested value", () => {
        const values = { controller: { service: { targetPorts: { https: "http" } } } };

        expect(getPath(values, "controller.service.targetPorts.https")).toBe("http");
        expect(getPath(values, "controller.service")).toStrictEqual({ targetPorts: { https: "http" } });
    });

    test("getPath returns undefined when part of the path is missing", () => {
        expect(getPath({ controller: {} }, "controller.service.targetPorts.https")).toBeUndefined();
        expect(getPath({ controller: { service: "ClusterIP" } }, "controller.service.targetPorts")).toBeUndefined();
        expect(getPath({ controller: null }, "controller.service")).toBeUndefined();
        expect(getPath(undefined, "controller.service")).toBeUndefined();
    });

    test("getPath keeps falsy values", () => {
        expect(getPath({ server: { serviceAccount: { create: false } } }, "server.serviceAccount.create")).toBe(false);
        expect(getPath({ replicas: 0 }, "replicas")).toBe(0);
    });

    test("mergePath sets a value on a path that does not exist yet", () => {
        const values = {};

        mergePath(values, "configs.repositories.bootstrap", { url: "https://example.com/repo.git" });

        expect(values).toStrictEqual({ configs: { repositories: { bootstrap: { url: "https://example.com/repo.git" } } } });
    });

    test("mergePath keeps the existing keys when both sides are objects", () => {
        const values = {};
        setPath(values, "server.serviceAccount.create", false);

        mergePath(values, "server", { volumes: [{ name: "secrets" }], volumeMounts: [{ name: "secrets" }] });

        expect(values).toStrictEqual({
            server: {
                serviceAccount: { create: false },
                volumes: [{ name: "secrets" }],
                volumeMounts: [{ name: "secrets" }]
            }
        });
    });

    test("mergePath replaces a value that is not an object", () => {
        const values = { server: "disabled", replicas: { min: 1 } };

        mergePath(values, "server", { enabled: true });
        mergePath(values, "replicas", 3);

        expect(values).toStrictEqual({ server: { enabled: true }, replicas: 3 });
    });

    test("flattenPaths flattens nested objects to dot-separated keys", () => {
        const flat = flattenPaths({ a: { b: { c: 1 }, d: "x" }, e: true });

        expect(flat).toStrictEqual({ "a.b.c": 1, "a.d": "x", "e": true });
    });

    test("flattenPaths addresses array items in brackets", () => {
        const flat = flattenPaths({ a: [{ b: 1 }, { b: 2, c: ["x", "y"] }], d: [[1, 2], [3]] });

        expect(flat).toStrictEqual({
            "a[0].b": 1,
            "a[1].b": 2,
            "a[1].c[0]": "x",
            "a[1].c[1]": "y",
            "d[0][0]": 1,
            "d[0][1]": 2,
            "d[1][0]": 3
        });
    });

    test("flattenPaths keeps empty objects, empty arrays, null and undefined as values", () => {
        const flat = flattenPaths({ a: {}, b: { c: [] }, d: null, e: undefined, f: { g: 0, h: "" } });

        expect(flat).toStrictEqual({ "a": {}, "b.c": [], "d": null, "e": undefined, "f.g": 0, "f.h": "" });
    });

    test("ArgoApplication passes values as flat helm parameters", () => {
        const application = new ArgoApplication({ repoUrl: "https://example.com/repo.git", path: "apps" });

        const generated = application.generate({
            name: "my-app",
            namespace: "my-namespace",
            values: {
                replicas: 2,
                ingress: { hosts: ["a.example.com", "b.example.com"], annotations: { "kubernetes.io/tls-acme": "true" } },
                resources: {},
                skipped: undefined
            }
        });

        expect(generated.spec.source.helm.parameters).toStrictEqual([
            { name: "replicas", value: "2" },
            { name: "ingress.hosts[0]", value: "a.example.com" },
            { name: "ingress.hosts[1]", value: "b.example.com" },
            { name: "ingress.annotations.kubernetes\\.io/tls-acme", value: "true" }
        ]);
    });
});
