import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
    getAppResourceValues,
    getDisplayLayouts,
    getJsonExampleData,
    getLatestPackageVersions,
    getPackageVersions,
    getSubformDataModels,
    hasCustomComponent,
    supportedResourceLanguage
} from "./functions.mjs";
import altinnStudioApps from "../data/altinnStudioApps.mjs";
import { clearTestmotorCache } from "../utils/testmotorClient.mjs";
import { createCachedFunction } from "../utils/cache.mjs";

const originalFetch = globalThis.fetch;
const originalToken = process.env.GITEA_TOKEN;
const originalExampleDir = process.env.EXAMPLE_DATA_DIR;
const originalWarn = console.warn;
const originalError = console.error;
const originalLog = console.log;

/**
 * Stubs global fetch with a Gitea-like response. `bodyForUrl` returns the file content for a requested URL, or
 * null to answer 404.
 */
function stubFetch(bodyForUrl) {
    globalThis.fetch = async (url) => {
        const body = bodyForUrl(String(url));
        if (body === null) {
            return { ok: false, status: 404, text: async () => "" };
        }
        return { ok: true, status: 200, text: async () => body };
    };
}

beforeEach(() => {
    process.env.GITEA_TOKEN = "test-token";
    // The skip paths log deliberately, and outside a run the logger writes straight to the console. Keep the test
    // output readable.
    console.warn = () => {};
    console.error = () => {};
    console.log = () => {};
});

afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) {
        delete process.env.GITEA_TOKEN;
    } else {
        process.env.GITEA_TOKEN = originalToken;
    }
    if (originalExampleDir === undefined) {
        delete process.env.EXAMPLE_DATA_DIR;
    } else {
        process.env.EXAMPLE_DATA_DIR = originalExampleDir;
    }
    console.warn = originalWarn;
    console.error = originalError;
    console.log = originalLog;
    clearTestmotorCache();
});

test("merges values per language when every resource file parses", async () => {
    stubFetch((url) => {
        if (url.includes("resource.nb.json")) return JSON.stringify({ resources: [{ id: "a", value: "bokmål" }] });
        return JSON.stringify({ resources: [{ id: "a", value: "nynorsk" }] });
    });

    const result = await getAppResourceValues();

    assert.equal(result.length, altinnStudioApps.length);
    assert.deepEqual(result[0].resourceValues, [{ id: "a", values: { nb: "bokmål", nn: "nynorsk" } }]);
});

test("merges resources whose ids name a property every object has", async () => {
    // The ids come from the app's resource files, so they can be anything, including names every object already has.
    const ids = ["constructor", "__proto__", "toString", "a"];
    stubFetch((url) => {
        const value = url.includes("resource.nb.json") ? "bokmål" : "nynorsk";
        return JSON.stringify({ resources: ids.map((id) => ({ id, value })) });
    });

    const result = await getAppResourceValues();

    assert.equal(result.length, altinnStudioApps.length);
    assert.deepEqual(
        result[0].resourceValues.map((resource) => [resource.id, resource.values.nb, resource.values.nn]),
        ids.map((id) => [id, "bokmål", "nynorsk"])
    );
    assert.equal(Object.hasOwn(Object.values, "nb"), false);
});

test("keeps the languages that parse when one resource file has no resources array", async () => {
    stubFetch((url) => {
        // Valid JSON with no "resources" array. The app keeps the language that parsed fine.
        if (url.includes("resource.nb.json")) return JSON.stringify({ language: "nb" });
        return JSON.stringify({ resources: [{ id: "a", value: "nynorsk" }] });
    });

    const result = await getAppResourceValues();

    assert.equal(result.length, altinnStudioApps.length);
    assert.deepEqual(result[0].resourceValues, [{ id: "a", values: { nn: "nynorsk" } }]);
});

test("does not read a resource file Altinn Studio says is larger than the limit, and keeps the other language", async () => {
    let oversizedRead = false;
    globalThis.fetch = async (url) => {
        if (String(url).includes("resource.nb.json")) {
            return {
                ok: true,
                status: 200,
                headers: new Headers({ "content-length": String(21 * 1024 * 1024) }),
                text: async () => {
                    oversizedRead = true;
                    return "{}";
                }
            };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({ resources: [{ id: "a", value: "nynorsk" }] }) };
    };

    const result = await getAppResourceValues();

    assert.equal(oversizedRead, false);
    assert.deepEqual(result[0].resourceValues, [{ id: "a", values: { nn: "nynorsk" } }]);
});

test("keeps the languages that parse when one resource file is missing", async () => {
    stubFetch((url) => (url.includes("resource.nb.json") ? null : JSON.stringify({ resources: [{ id: "a", value: "nynorsk" }] })));

    const result = await getAppResourceValues();

    assert.equal(result.length, altinnStudioApps.length);
    assert.deepEqual(result[0].resourceValues, [{ id: "a", values: { nn: "nynorsk" } }]);
});

test("skips an app when no resource file can be read", async () => {
    stubFetch(() => null);

    assert.deepEqual(await getAppResourceValues(), []);
});

test("restricts the fetch to a single supported language", async () => {
    const requested = [];
    stubFetch((url) => {
        requested.push(url);
        return JSON.stringify({ resources: [{ id: "a", value: "bokmål" }] });
    });

    const result = await getAppResourceValues("nb");

    assert.ok(requested.every((url) => url.includes("resource.nb.json")));
    assert.deepEqual(result[0].resourceValues, [{ id: "a", values: { nb: "bokmål" } }]);
});

/**
 * Stubs fetch with an upstream that accepts every request and never answers, so a request only ends when its signal aborts. Records whether each request carried a signal.
 */
function stubHangingFetch() {
    const signals = [];
    globalThis.fetch = (url, init) => {
        signals.push(init?.signal);
        return new Promise((resolve, reject) => {
            if (!init?.signal) return;
            init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
        });
    };
    return signals;
}

/** Sets REQUEST_TIMEOUT_MS for one test and puts it back afterwards. */
function withRequestTimeout(t, value) {
    const original = process.env.REQUEST_TIMEOUT_MS;
    process.env.REQUEST_TIMEOUT_MS = value;
    t.after(() => {
        if (original === undefined) delete process.env.REQUEST_TIMEOUT_MS;
        else process.env.REQUEST_TIMEOUT_MS = original;
    });
}

test("abandons an Altinn Studio request that is never answered, after REQUEST_TIMEOUT_MS", async (t) => {
    withRequestTimeout(t, "30");
    const signals = stubHangingFetch();

    const start = Date.now();
    const result = await getAppResourceValues("nb");

    // Every app's resource file timed out, so every app is skipped, as for any other failure to read it.
    assert.deepEqual(result, []);
    assert.ok(Date.now() - start < 2000, `took ${Date.now() - start} ms`);
    assert.ok(signals.length > 0 && signals.every((signal) => signal instanceof AbortSignal), "every request should carry a signal");
});

test("starts a request's timeout when it gets a slot, not while it waits for one", async (t) => {
    // Every answer comes well within the timeout, but there are more apps than slots (16), so the later requests wait a
    // full round before they are sent. Counting that wait against the timeout would abandon them unsent.
    withRequestTimeout(t, "300");
    let requests = 0;
    globalThis.fetch = async (url, init) => {
        requests += 1;
        await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, 200);
            init?.signal?.addEventListener("abort", () => (clearTimeout(timer), reject(init.signal.reason)), { once: true });
        });
        return { ok: true, status: 200, text: async () => JSON.stringify({ language: "nb", resources: [] }) };
    };

    const result = await getAppResourceValues("nb");

    assert.ok(requests > 16, `needs more requests than slots to mean anything, made ${requests}`);
    assert.equal(result.length, altinnStudioApps.length);
});

test("takes the latest stable Dibk.Ftpb.Common.AltinnApps version from the NuGet feed's version list", async () => {
    const requested = [];
    globalThis.fetch = async (url) => {
        requested.push(String(url));
        if (String(url).startsWith("https://nugetserver-api.ft.dibk.no/")) {
            const body = JSON.stringify({ versions: ["1.7.5", "2.0.0-alpha", "1.7.4"] });
            return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) };
        }
        return { ok: false, status: 404, text: async () => "" };
    };
    const versions = await getLatestPackageVersions();
    assert.equal(versions.dibkFtpbCommonAltinnApps, "1.7.5");
    assert.ok(requested.includes("https://nugetserver-api.ft.dibk.no/v3/package/dibk.ftpb.common.altinnapps/index.json"), requested.join(", "));
});

test("reads the npm version and the GitHub release tag, sending GitHub the User-Agent it requires", async () => {
    const headersFor = {};
    globalThis.fetch = async (url, init) => {
        const target = String(url);
        headersFor[new URL(target).host] = new Headers(init?.headers);
        if (target.startsWith("https://registry.npmjs.org/"))
            return { ok: true, status: 200, text: async () => JSON.stringify({ version: "17.11.1" }) };
        if (target.startsWith("https://api.github.com/")) return { ok: true, status: 200, text: async () => JSON.stringify({ tag_name: "v4.29.0" }) };
        return { ok: false, status: 404, text: async () => "" };
    };

    const versions = await getLatestPackageVersions();

    assert.equal(versions.altinnStudioCustomComponents, "17.11.1");
    assert.equal(versions.altinnAppFrontend, "4.29.0", "the leading v of the tag is dropped");
    assert.equal(headersFor["api.github.com"].get("user-agent"), "altinn-studio-custom-components-api");
});

test("answers null for the NuGet version when the feed does not know the package", async () => {
    stubFetch(() => null);
    const versions = await getLatestPackageVersions();
    assert.equal(versions.dibkFtpbCommonAltinnApps, null);
});

test("abandons the npm, GitHub and NuGet version lookups too, answering null for each", async (t) => {
    withRequestTimeout(t, "30");
    const signals = stubHangingFetch();

    const start = Date.now();
    const versions = await getLatestPackageVersions();

    assert.ok(Object.values(versions).every((version) => version === null));
    assert.ok(Date.now() - start < 2000, `took ${Date.now() - start} ms`);
    assert.ok(signals.length > 0 && signals.every((signal) => signal instanceof AbortSignal), "every request should carry a signal");
});

test("keeps the supported languages and turns everything else into 'all of them'", () => {
    assert.equal(supportedResourceLanguage("nb"), "nb");
    assert.equal(supportedResourceLanguage("nn"), "nn");

    // Anything else means the same as asking for nothing, so it has to reduce to the same value.
    assert.equal(supportedResourceLanguage("en"), null);
    assert.equal(supportedResourceLanguage(""), null);
    assert.equal(supportedResourceLanguage(undefined), null);
    assert.equal(supportedResourceLanguage("NB"), null);
    assert.equal(supportedResourceLanguage(" nb "), null);
});

test("narrows a query string that is not a string at all", () => {
    // Express parses ?language[]=nb into an array and ?language[a]=b into an object. Neither is a language, and
    // neither may reach a cache key as it stands.
    assert.equal(supportedResourceLanguage(["nb"]), null);
    assert.equal(supportedResourceLanguage({ toString: () => "nb" }), null);
});

test("gives every request that means 'all languages' the same cache entry", async () => {
    // The endpoint caches on the argument, so narrowing has to happen before the call rather than inside it:
    // otherwise each distinct spelling is a miss, and each miss is a full fan-out to Altinn Studio.
    let calls = 0;
    const cached = createCachedFunction(async () => {
        calls += 1;
        return "resources";
    });

    for (const asked of ["en", "de", "", undefined, ["nb"], { a: 1 }]) {
        await cached(supportedResourceLanguage(asked));
    }
    await cached(supportedResourceLanguage("nb"));
    await cached(supportedResourceLanguage("nb"));

    // One for "all of them", one for nb.
    assert.equal(calls, 2);
});

/**
 * Stubs Gitea so the first app in the catalogue answers `firstAppStatus` on the first round and every other request
 * answers a resource file, and counts the requests made.
 */
function stubResourcesWithFirstAppFailing(firstAppStatus) {
    const firstApp = altinnStudioApps[0];
    const state = { requests: 0, round: 1 };
    globalThis.fetch = async (url) => {
        state.requests += 1;
        if (state.round === 1 && String(url).includes(`/${firstApp.appOwner}/${firstApp.appName}/`)) {
            return { ok: false, status: firstAppStatus, text: async () => "" };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({ language: "nb", resources: [] }) };
    };
    return state;
}

test("does not cache resources that are missing an app because Altinn Studio answered 503 for it", async () => {
    const state = stubResourcesWithFirstAppFailing(503);
    const cached = createCachedFunction(getAppResourceValues);

    const first = await cached("nb");
    state.round = 2;
    const second = await cached("nb");

    assert.equal(first.length, altinnStudioApps.length - 1);
    // Fetched again, and complete this time, rather than the gap served for the rest of the TTL.
    assert.equal(second.length, altinnStudioApps.length);
});

test("caches resources that are missing an app for a reason that will not go away", async () => {
    const state = stubResourcesWithFirstAppFailing(403);
    const cached = createCachedFunction(getAppResourceValues);

    const first = await cached("nb");
    const requestsAfterFirst = state.requests;
    state.round = 2;
    const second = await cached("nb");

    assert.equal(first.length, altinnStudioApps.length - 1);
    assert.equal(state.requests, requestsAfterFirst);
    assert.equal(second, first);
});

for (const [host, failure] of [
    ["registry.npmjs.org", "could not be reached"],
    ["registry.npmjs.org", "answered 503"],
    ["api.github.com", "could not be reached"],
    ["api.github.com", "answered 503"]
]) {
    test(`does not cache latest versions when ${host} ${failure}`, async () => {
        let requests = 0;
        globalThis.fetch = async (url) => {
            requests += 1;
            if (String(url).includes(host)) {
                if (failure === "could not be reached") throw new TypeError("fetch failed");
                return { ok: false, status: 503, json: async () => ({}) };
            }
            return { ok: true, status: 200, json: async () => ({ version: "1.0.0", tag_name: "v1.0.0" }) };
        };
        const cached = createCachedFunction(getLatestPackageVersions);

        await cached();
        const requestsAfterFirst = requests;
        await cached();

        assert.equal(requests, 2 * requestsAfterFirst);
    });
}

test("caches latest versions when a lookup answers 404, which asking again will not change", async () => {
    let requests = 0;
    globalThis.fetch = async () => {
        requests += 1;
        return { ok: false, status: 404, json: async () => ({}) };
    };
    const cached = createCachedFunction(getLatestPackageVersions);

    await cached();
    const requestsAfterFirst = requests;
    await cached();

    assert.equal(requests, requestsAfterFirst);
});

/**
 * Example data, assembled from the testmotor and from disk.
 *
 * These run against the real app catalogue, because which apps share a data type is exactly what is under test:
 * a fixture catalogue could not go wrong in the way the real one does. Everything else is stubbed: the testmotor,
 * the schemas fetched from Altinn Studio, and the example directory.
 */

/** A schema every fixture file below validates against. */
const XSD = `<?xml version="1.0" encoding="utf-8"?>
<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" elementFormDefault="qualified">
    <xs:element name="skjema">
        <xs:complexType>
            <xs:sequence>
                <xs:element name="tittel" type="xs:string" />
            </xs:sequence>
        </xs:complexType>
    </xs:element>
</xs:schema>`;

/**
 * An example file that validates against XSD, carrying its own name so a test can tell the files apart.
 *
 * @param {string} tittel
 * @returns {string}
 */
function xml(tittel) {
    return `<?xml version="1.0" encoding="utf-8"?><skjema><tittel>${tittel}</tittel></skjema>`;
}

/** An example file that does not validate against XSD. */
const INVALID_XML = `<?xml version="1.0" encoding="utf-8"?><skjema><ukjentFelt>nei</ukjentFelt></skjema>`;

/**
 * Stubs both upstreams: the testmotor's endpoints and the schema fetch from Altinn Studio.
 *
 * The attachment endpoints answer the way the testmotor does: a list of attachment types per app, and each file
 * downloaded by the `fileName` header, with a 404 for a name it does not hold. Every testmotor request is recorded.
 *
 * @param {Object} options
 * @param {Array<{appId: string, mainFormId: string}>} [options.apps] - What /api/altinn-app answers, `appId` being `{org}/{appName}`.
 * @param {Object<string, Array<{name: string, contents: string}>>} [options.xmlByApp] - Per `{org}/{appName}`, the files
 *   /api/xml/{org}/{appName} answers, wrapped as the testmotor wraps them.
 * @param {Object<string, Object<string, Array<{fileName: string, contents: string|null}>>>} [options.subformsByApp] -
 *   Per `{org}/{appName}` and subform data type, the predefined files. A null `contents` is listed but answers 404 when downloaded.
 * @param {Object<string, Array<{name: string, contents: string}>>} [options.nynorskByApp] - Per `{org}/{appName}`, the
 *   files /api/xml/{org}/{appName}?lang=nn answers as Nynorsk. An app without an entry is answered its Bokmål files
 *   instead, as the testmotor does.
 * @param {boolean} [options.nynorskDown] - Make only the requests for Nynorsk fail.
 * @param {boolean} [options.testmotorDown] - Make every testmotor request fail.
 * @param {string|null} [options.xsd] - The schema every data type resolves to, or null to answer 404.
 * @param {string} [options.xsdError] - A schema path fragment to answer 500 for. A 404 means "no schema" and is
 *   handled; a 500 throws out of the fetch helper instead, which is the other path.
 */
function stubExampleSources({
    apps = [],
    xmlByApp = {},
    nynorskByApp = {},
    nynorskDown = false,
    subformsByApp = {},
    testmotorDown = false,
    xsd = XSD,
    xsdError = null
}) {
    clearTestmotorCache();
    const testmotorCalls = [];
    const schemaCalls = [];
    globalThis.fetch = async (url, init) => {
        const target = String(url);
        if (target.includes("testmotor.ft-test.dibk.no")) {
            testmotorCalls.push(target);
            if (testmotorDown) {
                throw new TypeError("fetch failed");
            }
            const attachment = target.split("/api/attachment/")[1];
            if (attachment !== undefined) {
                const [org, appName, dataType] = attachment.split("/").map(decodeURIComponent);
                const types = subformsByApp[`${org}/${appName}`] ?? {};
                if (dataType === undefined) {
                    const list = Object.entries(types).map(([id, files]) => ({
                        id,
                        predefined: files.map(({ fileName }) => ({ fileName }))
                    }));
                    return { ok: true, status: 200, statusText: "OK", text: async () => JSON.stringify(list) };
                }
                const fileName = new Headers(init?.headers).get("fileName");
                const file = (types[dataType] ?? []).find((candidate) => candidate.fileName === fileName);
                if (!file || file.contents === null) {
                    return { ok: false, status: 404, statusText: "Not Found", text: async () => "Fant ikke vedlegg" };
                }
                return { ok: true, status: 200, statusText: "OK", text: async () => file.contents };
            }
            const { pathname, searchParams } = new URL(target);
            const xmlAppId = pathname.split("/api/xml/")[1]?.split("/").map(decodeURIComponent).join("/");
            const nynorsk = searchParams.get("lang") === "nn";
            if (nynorsk && nynorskDown) {
                throw new TypeError("fetch failed");
            }
            const body = pathname.endsWith("/api/altinn-app")
                ? apps
                : nynorsk && nynorskByApp[xmlAppId]
                  ? { lang: "nn", isFallback: false, files: nynorskByApp[xmlAppId] }
                  : { lang: "nb", isFallback: nynorsk, files: xmlByApp[xmlAppId] ?? [] };
            return { ok: true, status: 200, statusText: "OK", json: async () => body, text: async () => JSON.stringify(body) };
        }
        if (target.endsWith(".xsd")) {
            schemaCalls.push(target);
            if (xsdError && target.includes(xsdError)) {
                return { ok: false, status: 500, statusText: "Internal Server Error", text: async () => "" };
            }
            if (xsd !== null) {
                return { ok: true, status: 200, text: async () => xsd };
            }
        }
        return { ok: false, status: 404, text: async () => "" };
    };
    return { testmotorCalls, schemaCalls };
}

/**
 * Writes an example directory and points EXAMPLE_DATA_DIR at it for the duration of the test.
 *
 * @param {import("node:test").TestContext} t
 * @param {Object<string, string>} files - Path under the example root, relative, to file contents.
 * @returns {Promise<string>} The directory.
 */
async function withExampleDir(t, files) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "example-data-"));
    for (const [relativePath, contents] of Object.entries(files)) {
        const filePath = path.join(dir, relativePath);
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await fs.writeFile(filePath, contents, "utf8");
    }
    process.env.EXAMPLE_DATA_DIR = dir;
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    return dir;
}

/**
 * The entry for one app's own examples.
 *
 * @param {Array<Object>} result
 * @param {string} appName
 * @returns {Object|undefined}
 */
function entryForApp(result, appName) {
    const app = altinnStudioApps.find((candidate) => candidate.appName === appName);
    return result.find((entry) => entry.appName === appName && entry.dataType === app.dataType);
}

/**
 * The main form entries, which name an app and that app's own data type. A subform entry names an app too, the one
 * it was read through, but under the subform's data type.
 *
 * @param {Array<Object>} result
 * @returns {Array<Object>}
 */
function mainFormEntries(result) {
    return result.filter((entry) => altinnStudioApps.some((app) => app.appName === entry.appName && app.dataType === entry.dataType));
}

/**
 * The entry for one subform as one app holds it.
 *
 * @param {Array<Object>} result
 * @param {string} appName
 * @param {string} dataType
 * @returns {Object|undefined}
 */
function subformEntry(result, appName, dataType) {
    return result.find((entry) => entry.appName === appName && entry.dataType === dataType);
}

/** The apps in the catalogue that declare a subform data type, in catalogue order. */
function appsDeclaring(dataType) {
    return altinnStudioApps.filter((app) => app.subForms?.some((subForm) => subForm.dataType === dataType));
}

test("keys main form examples on the app, so two apps sharing a data type keep their own", async () => {
    // varselplanoppstart-v3 and varselplanoppstart-v4 are both filed under Planvarsel and hold different files.
    // Keyed on the data type alone, one of them was being shown the other's examples.
    stubExampleSources({
        apps: [
            { appId: "dibk/varselplanoppstart-v3", mainFormId: "Planvarsel" },
            { appId: "dibk/varselplanoppstart-v4", mainFormId: "Planvarsel" }
        ],
        xmlByApp: {
            "dibk/varselplanoppstart-v3": [{ name: "Standard", contents: xml("v3 standard") }],
            "dibk/varselplanoppstart-v4": [
                { name: "Standard", contents: xml("v4 standard") },
                { name: "Automatiseringskrav", contents: xml("v4 automatisering") }
            ]
        }
    });

    const result = await getJsonExampleData();

    assert.deepEqual(entryForApp(result, "varselplanoppstart-v3").files, [{ name: "Standard", lang: "nb", data: { tittel: "v3 standard" } }]);
    assert.deepEqual(entryForApp(result, "varselplanoppstart-v4").files, [
        { name: "Standard", lang: "nb", data: { tittel: "v4 standard" } },
        { name: "Automatiseringskrav", lang: "nb", data: { tittel: "v4 automatisering" } }
    ]);
});

test("keeps the order the testmotor answers files in", async () => {
    // The ordering prefix is stripped before the files arrive, so sorting the stems would put Maksimumsversjon
    // ahead of Minimumsversjon by accident rather than by intent.
    stubExampleSources({
        apps: [{ appId: "dibk/an-v2", mainFormId: "AN" }],
        xmlByApp: {
            "dibk/an-v2": [
                { name: "Maksimumsversjon", contents: xml("maks") },
                { name: "Minimumsversjon", contents: xml("min") },
                { name: "Automatiseringskrav", contents: xml("auto") }
            ]
        }
    });

    const result = await getJsonExampleData();

    assert.deepEqual(
        entryForApp(result, "an-v2").files.map((file) => file.name),
        ["Maksimumsversjon", "Minimumsversjon", "Automatiseringskrav"]
    );
});

test("reads from disk for an app the testmotor does not hold, stripping the prefix and the extension", async (t) => {
    // hoeringettersynuttalelse-v2 is the one main form the testmotor has no data for.
    await withExampleDir(t, {
        "forms/HoeringOgOffentligEttersynUttalelse/02_uttalelse.xml": xml("uttalelse"),
        "forms/HoeringOgOffentligEttersynUttalelse/01_standard.xml": xml("standard")
    });
    stubExampleSources({ apps: [{ appId: "dibk/an-v2", mainFormId: "AN" }] });

    const result = await getJsonExampleData();
    const entry = entryForApp(result, "hoeringettersynuttalelse-v2");

    assert.equal(entry.error, null);
    assert.deepEqual(entry.files, [
        { name: "standard", lang: "nb", data: { tittel: "standard" } },
        { name: "uttalelse", lang: "nb", data: { tittel: "uttalelse" } }
    ]);
});

test("refuses a disk folder that two apps claim", async (t) => {
    // A folder is named after the data type, so a folder called Planvarsel cannot say whether it is
    // varselplanoppstart-v3's or varselplanoppstart-v4's.
    await withExampleDir(t, { "forms/Planvarsel/01_Standard.xml": xml("whose is this?") });
    stubExampleSources({ apps: [] });

    const result = await getJsonExampleData();

    assert.deepEqual(entryForApp(result, "varselplanoppstart-v3").files, []);
    assert.deepEqual(entryForApp(result, "varselplanoppstart-v4").files, []);
});

test("carries the reason on every app when the testmotor cannot be reached", async () => {
    // "No examples" and "could not reach the examples" are different answers, and only one of them is ours.
    stubExampleSources({ testmotorDown: true });

    const result = await getJsonExampleData();
    const entry = entryForApp(result, "fa-v5");

    assert.deepEqual(entry.files, []);
    assert.match(entry.error, /could not be reached: fetch failed/);
});

test("still serves a disk-backed app when the testmotor is down", async (t) => {
    // Its examples never depended on the testmotor, so an outage there is not a reason to lose them.
    await withExampleDir(t, { "forms/HoeringOgOffentligEttersynUttalelse/01_uttalelse.xml": xml("uttalelse") });
    stubExampleSources({ testmotorDown: true });

    const result = await getJsonExampleData();
    const entry = entryForApp(result, "hoeringettersynuttalelse-v2");

    assert.equal(entry.error, null);
    assert.deepEqual(entry.files, [{ name: "uttalelse", lang: "nb", data: { tittel: "uttalelse" } }]);
});

test("gives an app with no examples anywhere an entry and no error", async () => {
    // ts-v1 is one of the reply forms, which have example data from neither source. That is an absence, not a
    // failure, and it has to read as one.
    stubExampleSources({ apps: [{ appId: "dibk/an-v2", mainFormId: "AN" }] });

    const result = await getJsonExampleData();
    const entry = entryForApp(result, "ts-v1");

    assert.deepEqual(entry.files, []);
    assert.equal(entry.error, null);
});

test("skips one example that fails validation and keeps the rest", async () => {
    stubExampleSources({
        apps: [{ appId: "dibk/an-v2", mainFormId: "AN" }],
        xmlByApp: {
            "dibk/an-v2": [
                { name: "Maksimumsversjon", contents: xml("maks") },
                { name: "Ugyldig", contents: INVALID_XML },
                { name: "Minimumsversjon", contents: xml("min") }
            ]
        }
    });

    const result = await getJsonExampleData();

    assert.deepEqual(
        entryForApp(result, "an-v2").files.map((file) => file.name),
        ["Maksimumsversjon", "Minimumsversjon"]
    );
});

test("reports the schema when it is the schema that could not be read", async () => {
    stubExampleSources({
        apps: [{ appId: "dibk/an-v2", mainFormId: "AN" }],
        xmlByApp: { "dibk/an-v2": [{ name: "Maksimumsversjon", contents: xml("maks") }] },
        xsd: null
    });

    const result = await getJsonExampleData();
    const entry = entryForApp(result, "an-v2");

    assert.deepEqual(entry.files, []);
    assert.match(entry.error, /App\/models\/AN\.xsd could not be read from Altinn Studio/);
});

test("asks the testmotor for an app under its own org, and takes nothing from another org's app of the same name", async () => {
    // The testmotor holds hb/et-v4 as well as dibk/et-v4, and the app name alone does not tell them apart.
    const { testmotorCalls } = stubExampleSources({
        apps: [
            { appId: "hb/fa-v5", mainFormId: "FA" },
            { appId: "hb/disp-v1", mainFormId: "DS" },
            { appId: "dibk/an-v2", mainFormId: "AN" }
        ],
        xmlByApp: {
            "hb/fa-v5": [{ name: "Husbanken", contents: xml("hb") }],
            "dibk/an-v2": [{ name: "Standard", contents: xml("an") }]
        },
        subformsByApp: { "hb/disp-v1": { DispensasjonssoeknadDataV1: [{ fileName: "Husbanken.xml", contents: xml("hb") }] } }
    });

    const result = await getJsonExampleData();

    assert.deepEqual(entryForApp(result, "an-v2").files, [{ name: "Standard", lang: "nb", data: { tittel: "an" } }]);
    assert.deepEqual(entryForApp(result, "fa-v5").files, []);
    assert.deepEqual(subformEntry(result, "disp-v1", "DispensasjonssoeknadDataV1").files, []);
    assert.deepEqual(
        testmotorCalls.map((url) => new URL(url).pathname),
        ["/api/altinn-app", "/api/xml/dibk/an-v2"]
    );
});

test("lists an app's Nynorsk examples after its Bokmål ones, each marked with its language", async () => {
    const { testmotorCalls } = stubExampleSources({
        apps: [
            { appId: "dat/byggesak-samtykke-v3", mainFormId: "ArbeidstilsynetSamtykkeSoknad", supportsNynorsk: true },
            { appId: "dibk/an-v2", mainFormId: "AN" }
        ],
        xmlByApp: {
            "dat/byggesak-samtykke-v3": [
                { name: "Standard", contents: xml("standard") },
                { name: "ManuellBehandling", contents: xml("manuell") }
            ],
            "dibk/an-v2": [{ name: "Standard", contents: xml("an") }]
        },
        nynorskByApp: {
            "dat/byggesak-samtykke-v3": [
                { name: "Standard_nn", contents: xml("standard nn") },
                { name: "ManuellBehandling_nn", contents: xml("manuell nn") }
            ]
        }
    });

    const result = await getJsonExampleData();

    assert.deepEqual(entryForApp(result, "byggesak-samtykke-v3").files, [
        { name: "Standard", lang: "nb", data: { tittel: "standard" } },
        { name: "ManuellBehandling", lang: "nb", data: { tittel: "manuell" } },
        { name: "Standard_nn", lang: "nn", data: { tittel: "standard nn" } },
        { name: "ManuellBehandling_nn", lang: "nn", data: { tittel: "manuell nn" } }
    ]);
    assert.deepEqual(entryForApp(result, "an-v2").files, [{ name: "Standard", lang: "nb", data: { tittel: "an" } }]);
    // Nynorsk is asked for only where the testmotor says it is kept.
    assert.deepEqual(
        testmotorCalls
            .map((url) => new URL(url))
            .filter((url) => url.search !== "")
            .map((url) => url.pathname + url.search),
        ["/api/xml/dat/byggesak-samtykke-v3?lang=nn"]
    );
});

test("lists no Nynorsk examples when the testmotor answers Bokmål for them", async () => {
    stubExampleSources({
        apps: [{ appId: "dat/byggesak-samtykke-v3", mainFormId: "ArbeidstilsynetSamtykkeSoknad", supportsNynorsk: true }],
        xmlByApp: { "dat/byggesak-samtykke-v3": [{ name: "Standard", contents: xml("standard") }] }
    });

    const result = await getJsonExampleData();

    assert.deepEqual(entryForApp(result, "byggesak-samtykke-v3").files, [{ name: "Standard", lang: "nb", data: { tittel: "standard" } }]);
});

test("keeps the Bokmål examples when the Nynorsk ones cannot be fetched", async () => {
    stubExampleSources({
        apps: [{ appId: "dat/byggesak-samtykke-v3", mainFormId: "ArbeidstilsynetSamtykkeSoknad", supportsNynorsk: true }],
        xmlByApp: { "dat/byggesak-samtykke-v3": [{ name: "Standard", contents: xml("standard") }] },
        nynorskByApp: { "dat/byggesak-samtykke-v3": [{ name: "Standard_nn", contents: xml("standard nn") }] },
        nynorskDown: true
    });

    const result = await getJsonExampleData();
    const entry = entryForApp(result, "byggesak-samtykke-v3");

    assert.deepEqual(entry.files, [{ name: "Standard", lang: "nb", data: { tittel: "standard" } }]);
    assert.equal(entry.error, null);
});

test("asks for a catalogue app from another org under that org", async (t) => {
    // Every app the catalogue holds today is dibk's, so without one from another org a hard-coded "dibk/" would pass.
    const husbanken = {
        appOwner: "hb",
        appName: "et-v4",
        dataType: "ET",
        subForms: [{ appName: "dispensasjonssoeknad-v1", dataType: "DispensasjonssoeknadDataV1" }]
    };
    altinnStudioApps.push(husbanken);
    t.after(() => altinnStudioApps.splice(altinnStudioApps.indexOf(husbanken), 1));
    stubExampleSources({
        apps: [{ appId: "hb/et-v4", mainFormId: "ET" }],
        xmlByApp: { "hb/et-v4": [{ name: "Husbanken", contents: xml("hb") }] },
        subformsByApp: { "hb/et-v4": { DispensasjonssoeknadDataV1: [{ fileName: "Husbanken.xml", contents: xml("hb disp") }] } }
    });

    const result = await getJsonExampleData();
    const entries = result.filter((entry) => entry.appOwner === "hb");

    assert.deepEqual(entries, [
        { appOwner: "hb", appName: "et-v4", dataType: "ET", error: null, files: [{ name: "Husbanken", lang: "nb", data: { tittel: "hb" } }] },
        {
            appOwner: "hb",
            appName: "et-v4",
            dataType: "DispensasjonssoeknadDataV1",
            error: null,
            files: [{ name: "Husbanken", lang: "nb", data: { tittel: "hb disp" } }]
        }
    ]);
});

test("files a subform under each app that declares it, with that app's own files", async () => {
    // The testmotor files subform examples per app, and DispensasjonssoeknadDataV1 holds different files under
    // disp-v1 and fts-v1. One shared set would show one of them the other's examples.
    stubExampleSources({
        apps: [
            { appId: "dibk/disp-v1", mainFormId: "DS" },
            { appId: "dibk/fts-v1", mainFormId: "FTS" }
        ],
        subformsByApp: {
            "dibk/disp-v1": { DispensasjonssoeknadDataV1: [{ fileName: "Dispensasjonssoeknad1.xml", contents: xml("disp") }] },
            "dibk/fts-v1": {
                DispensasjonssoeknadDataV1: [
                    { fileName: "Dispensasjonssoeknad1.xml", contents: xml("fts en") },
                    { fileName: "DispensasjonssoeknadV1.xml", contents: xml("fts to") }
                ]
            }
        }
    });

    const result = await getJsonExampleData();

    assert.deepEqual(subformEntry(result, "disp-v1", "DispensasjonssoeknadDataV1"), {
        appOwner: "dibk",
        appName: "disp-v1",
        dataType: "DispensasjonssoeknadDataV1",
        error: null,
        files: [{ name: "Dispensasjonssoeknad1", lang: "nb", data: { tittel: "disp" } }]
    });
    assert.deepEqual(subformEntry(result, "fts-v1", "DispensasjonssoeknadDataV1").files, [
        { name: "Dispensasjonssoeknad1", lang: "nb", data: { tittel: "fts en" } },
        { name: "DispensasjonssoeknadV1", lang: "nb", data: { tittel: "fts to" } }
    ]);
    for (const app of appsDeclaring("DispensasjonssoeknadDataV1")) {
        assert.ok(subformEntry(result, app.appName, "DispensasjonssoeknadDataV1"), `${app.appName} should have its own entry`);
    }
});

test("reads a subform once per app", async () => {
    const { testmotorCalls, schemaCalls } = stubExampleSources({
        apps: [{ appId: "dibk/disp-v1", mainFormId: "DS" }],
        subformsByApp: { "dibk/disp-v1": { DispensasjonssoeknadDataV1: [{ fileName: "Dispensasjonssoeknad1.xml", contents: xml("disp") }] } }
    });

    await getJsonExampleData();

    const downloads = testmotorCalls.filter((url) => url.endsWith("/api/attachment/dibk/disp-v1/DispensasjonssoeknadDataV1"));
    assert.equal(downloads.length, 1);
    // The schema comes from the repository of the app the subform was read through.
    const schemas = schemaCalls.filter((url) => url.includes("DispensasjonssoeknadDataV1.xsd"));
    assert.equal(schemas.length, 1);
    assert.match(schemas[0], /disp-v1/);
});

test("gives a subform no examples and no error under an app the testmotor does not hold", async () => {
    // An absence, as for a main form, and nothing is asked for that app at all.
    const { testmotorCalls } = stubExampleSources({ apps: [{ appId: "dibk/an-v2", mainFormId: "AN" }] });

    const result = await getJsonExampleData();
    const entry = subformEntry(result, "disp-v1", "DispensasjonssoeknadDataV1");

    assert.deepEqual(entry.files, []);
    assert.equal(entry.error, null);
    assert.equal(
        testmotorCalls.some((url) => url.includes("/api/attachment/")),
        false
    );
});

test("carries the reason on every subform when the testmotor cannot be reached, without asking per subform", async () => {
    const { testmotorCalls } = stubExampleSources({ testmotorDown: true });

    const result = await getJsonExampleData();

    for (const entry of result.filter((candidate) => candidate.dataType === "GjennomfoeringsplanDataV7")) {
        assert.deepEqual(entry.files, []);
        assert.match(entry.error, /could not be reached: fetch failed/);
    }
    assert.deepEqual(
        testmotorCalls.map((url) => new URL(url).pathname),
        ["/api/altinn-app"]
    );
});

test("carries the reason on that app's subform when a download fails, naming the file", async () => {
    stubExampleSources({
        apps: [
            { appId: "dibk/disp-v1", mainFormId: "DS" },
            { appId: "dibk/es-v2", mainFormId: "ES" }
        ],
        subformsByApp: {
            "dibk/disp-v1": { DispensasjonssoeknadDataV1: [{ fileName: "Mangler.xml", contents: null }] },
            "dibk/es-v2": { DispensasjonssoeknadDataV1: [{ fileName: "Finnes.xml", contents: xml("es") }] }
        }
    });

    const result = await getJsonExampleData();

    const failed = subformEntry(result, "disp-v1", "DispensasjonssoeknadDataV1");
    assert.deepEqual(failed.files, []);
    assert.match(failed.error, /\(file Mangler\.xml\) answered 404/);
    assert.deepEqual(subformEntry(result, "es-v2", "DispensasjonssoeknadDataV1").files, [{ name: "Finnes", lang: "nb", data: { tittel: "es" } }]);
    assert.equal(entryForApp(result, "disp-v1").error, null, "the main form is not affected");
});

test("gives every tracked app an entry of its own", async () => {
    stubExampleSources({ apps: [] });

    const result = await getJsonExampleData();

    assert.equal(mainFormEntries(result).length, altinnStudioApps.length);
});

test("reports the schema when it is the schema that could not be parsed", async () => {
    // The schema is parsed once for the whole set, so a schema that is not a schema fails once. Blaming the files
    // individually would point at the wrong thing: they are fine, and there is nothing to validate them against.
    stubExampleSources({
        apps: [{ appId: "dibk/an-v2", mainFormId: "AN" }],
        xmlByApp: { "dibk/an-v2": [{ name: "Maksimumsversjon", contents: xml("maks") }] },
        xsd: "this is not a schema"
    });

    const result = await getJsonExampleData();
    const entry = entryForApp(result, "an-v2");

    assert.deepEqual(entry.files, []);
    assert.match(entry.error, /App\/models\/AN\.xsd could not be parsed as a schema/);
});

test("carries the reason on the app when a schema request fails outright", async () => {
    // The backstop: a 404 resolves to null and is reported as a missing schema, but a 500 throws out of the fetch
    // helper. That has to become this app's error rather than escaping into the run.
    stubExampleSources({
        apps: [{ appId: "dibk/an-v2", mainFormId: "AN" }],
        xmlByApp: { "dibk/an-v2": [{ name: "Maksimumsversjon", contents: xml("maks") }] },
        xsdError: "AN.xsd"
    });

    const result = await getJsonExampleData();
    const entry = entryForApp(result, "an-v2");

    assert.deepEqual(entry.files, []);
    assert.match(entry.error, /status 500/);
    // And it costs that app only. Every other app still gets its entry.
    assert.equal(mainFormEntries(result).length, altinnStudioApps.length);
});

test("carries the reason on a subform that could not be processed, and on nothing else", async () => {
    // A schema request that fails outright throws, and costs that subform under that app rather than the app. The
    // entry stays, so the dashboard can say the examples could not be fetched rather than that there are none.
    const gjennomfoeringsplan = { GjennomfoeringsplanDataV7: [{ fileName: "GjennomfoeringsplanDataV7.xml", contents: xml("plan") }] };
    stubExampleSources({
        apps: [{ appId: "dibk/fa-v5", mainFormId: "FA" }],
        subformsByApp: { "dibk/fa-v5": gjennomfoeringsplan },
        xsdError: "GjennomfoeringsplanDataV7.xsd"
    });

    const result = await getJsonExampleData();

    assert.ok(
        result.every((entry) => entry !== null),
        "a subform that could not be processed must leave no hole in the result"
    );
    const entry = subformEntry(result, "fa-v5", "GjennomfoeringsplanDataV7");
    assert.deepEqual(entry.files, []);
    assert.match(entry.error, /status 500/);
    assert.equal(mainFormEntries(result).length, altinnStudioApps.length);
});

test("answers in catalogue order, each app's subforms after its main form, and every entry naming its app", async () => {
    // The apps are fetched concurrently, so the order they finish in is not the order they are named in. What the
    // dashboard receives has to be the catalogue's order regardless of which app's upstream answered first.
    stubExampleSources({ apps: [] });

    const result = await getJsonExampleData();

    const expected = altinnStudioApps.flatMap((app) => [
        `${app.appOwner}/${app.appName}:${app.dataType}`,
        ...(app.subForms ?? []).map(({ dataType }) => `${app.appOwner}/${app.appName}:${dataType}`)
    ]);
    assert.deepEqual(
        result.map((entry) => `${entry.appOwner}/${entry.appName}:${entry.dataType}`),
        expected
    );
});

/**
 * A minimal Altinn-shaped model whose one field is named after the app holding it, so a test can tell whose copy it got.
 *
 * @param {string} fieldName
 * @returns {string}
 */
function subformXsd(fieldName) {
    return `<?xml version="1.0"?>
<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema">
    <xs:element name="Subform">
        <xs:complexType>
            <xs:sequence><xs:element name="${fieldName}" type="xs:string" /></xs:sequence>
        </xs:complexType>
    </xs:element>
</xs:schema>`;
}

/**
 * @param {string} url - A Gitea raw URL.
 * @returns {{appName: string, fileName: string} | null}
 */
function modelRequest(url) {
    const match = url.match(/\/repos\/[^/]+\/([^/]+)\/raw\/branch\/[^/]+\/App\/models\/([^/]+)\.xsd$/);
    return match ? { appName: match[1], dataType: match[2] } : null;
}

/** The apps the catalogue says declare each subform data type, in the order it first declares each. */
function catalogueSubformDeclarers() {
    const declarers = new Map();
    for (const app of altinnStudioApps) {
        for (const { dataType } of app.subForms ?? []) {
            declarers.set(dataType, [...(declarers.get(dataType) ?? []), app.appName]);
        }
    }
    return declarers;
}

test("answers each subform data type once, with a copy from every app declaring it, in catalogue order", async () => {
    stubFetch((url) => {
        const request = modelRequest(url);
        return request ? subformXsd(`felt_${request.appName}`) : null;
    });

    const result = await getSubformDataModels();

    const declarers = catalogueSubformDeclarers();
    assert.ok(
        [...declarers.values()].some((apps) => apps.length > 1),
        "expected the catalogue to share at least one subform"
    );
    assert.deepEqual(
        result.map((entry) => [entry.dataType, entry.copies.map((copy) => copy.appName)]),
        [...declarers]
    );
    for (const entry of result) {
        for (const copy of entry.copies) {
            assert.equal(copy.error, null);
            assert.equal(copy.rootElement, "Subform");
            assert.deepEqual(
                copy.fields.map((field) => field.path),
                [`felt_${copy.appName}`],
                `${copy.appName} was answered with another app's copy`
            );
        }
    }
});

test("reads each copy from the app holding it, once, by the subform's data type", async () => {
    const requested = [];
    stubFetch((url) => {
        const request = modelRequest(url);
        if (request) requested.push(`${request.appName} ${request.dataType}`);
        return request ? subformXsd("felt") : null;
    });

    await getSubformDataModels();

    const expected = [...catalogueSubformDeclarers()].flatMap(([dataType, apps]) => apps.map((appName) => `${appName} ${dataType}`));
    assert.deepEqual([...requested].sort(), [...expected].sort());
});

test("carries the reason on a copy that could not be read, and keeps the other copies", async () => {
    const [dataType, [missingApp, keptApp]] = [...catalogueSubformDeclarers()].find(([, apps]) => apps.length > 1);
    stubFetch((url) => {
        const request = modelRequest(url);
        if (!request || request.appName === missingApp) return null;
        return subformXsd("felt");
    });

    const entry = (await getSubformDataModels()).find((candidate) => candidate.dataType === dataType);
    const missing = entry.copies.find((copy) => copy.appName === missingApp);
    const kept = entry.copies.find((copy) => copy.appName === keptApp);

    assert.deepEqual(missing, {
        appOwner: "dibk",
        appName: missingApp,
        error: `App/models/${dataType}.xsd could not be read from Altinn Studio.`,
        rootElement: null,
        fields: []
    });
    assert.equal(kept.error, null);
    assert.equal(kept.fields.length, 1);
});

test("tells a schema that is not one apart from one that could not be read", async () => {
    const [dataType, [loginPageApp, brokenApp]] = [...catalogueSubformDeclarers()].find(([, apps]) => apps.length > 1);
    stubFetch((url) => {
        const request = modelRequest(url);
        if (!request) return null;
        if (request.appName === loginPageApp) return "<html><body>Logg inn</body></html>";
        if (request.appName === brokenApp) return "<xs:schema";
        return subformXsd("felt");
    });

    const entry = (await getSubformDataModels()).find((candidate) => candidate.dataType === dataType);
    const copyFor = (appName) => entry.copies.find((copy) => copy.appName === appName);

    assert.equal(copyFor(loginPageApp).error, `App/models/${dataType}.xsd declares no root element, so it could not be read as a schema.`);
    assert.match(copyFor(brokenApp).error, new RegExp(`^App/models/${dataType}\\.xsd could not be parsed as a schema \\(.+\\)\\.$`));
    assert.deepEqual(copyFor(brokenApp).fields, []);
});

test("carries the reason on a copy whose request failed outright, and keeps the other copies", async () => {
    const [dataType, [failingApp, keptApp]] = [...catalogueSubformDeclarers()].find(([, apps]) => apps.length > 1);
    globalThis.fetch = async (url) => {
        const request = modelRequest(String(url));
        if (request?.appName === failingApp) return { ok: false, status: 500, text: async () => "" };
        return { ok: true, status: 200, text: async () => subformXsd("felt") };
    };

    const entry = (await getSubformDataModels()).find((candidate) => candidate.dataType === dataType);

    assert.match(
        entry.copies.find((copy) => copy.appName === failingApp).error,
        new RegExp(`^App/models/${dataType}\\.xsd could not be fetched from Altinn Studio \\(.*status 500.*\\)\\.$`)
    );
    assert.equal(entry.copies.find((copy) => copy.appName === keptApp).error, null);
});

/** The three files getPackageVersions reads for every app, with the App.csproj answer left to the test. */
function packageVersionFiles(csprojForUrl) {
    return (url) => {
        if (url.endsWith("App/package-lock.json")) {
            return JSON.stringify({ packages: { "node_modules/@arkitektum/altinn-studio-custom-components": { version: "17.11.1" } } });
        }
        if (url.endsWith("App/views/Home/Index.cshtml")) {
            return '<meta data-altinn-app-frontend-version="4.15.0" /><link href="/altinn-app-frontend/4/altinn-app-frontend.css" />';
        }
        if (url.endsWith("App/App.csproj")) {
            return csprojForUrl(url);
        }
        return null;
    };
}

test("reads the Dibk.Ftpb.Common.AltinnApps version from each app's App.csproj", async () => {
    stubFetch(packageVersionFiles(() => '<PackageReference Include="Dibk.Ftpb.Common.AltinnApps" Version="0.7.1" />'));
    const versions = await getPackageVersions();
    assert.equal(versions.length, altinnStudioApps.length);
    assert.deepEqual(versions[0].packageVersions, {
        altinnStudioCustomComponents: "17.11.1",
        altinnAppFrontendCSS: "4",
        altinnAppFrontendJS: "4.15.0",
        dibkFtpbCommonAltinnApps: "0.7.1"
    });
});

test("keeps an app whose App.csproj is missing or fails, with no Dibk.Ftpb.Common.AltinnApps version", async () => {
    const [missing, failing] = altinnStudioApps;
    globalThis.fetch = async (url) => {
        const text = String(url);
        if (text.includes(`/${failing.appOwner}/${failing.appName}/`) && text.endsWith("App/App.csproj")) {
            return { ok: false, status: 500, text: async () => "" };
        }
        const body = packageVersionFiles((csprojUrl) =>
            csprojUrl.includes(`/${missing.appOwner}/${missing.appName}/`)
                ? null
                : '<PackageReference Include="Dibk.Ftpb.Common.AltinnApps" Version="1.0.0" />'
        )(text);
        return body === null ? { ok: false, status: 404, text: async () => "" } : { ok: true, status: 200, text: async () => body };
    };
    const versions = await getPackageVersions();
    assert.equal(versions.length, altinnStudioApps.length);
    const byApp = (app) => versions.find((version) => version.appOwner === app.appOwner && version.appName === app.appName);
    assert.equal(byApp(missing).packageVersions.dibkFtpbCommonAltinnApps, null);
    assert.equal(byApp(missing).packageVersions.altinnStudioCustomComponents, "17.11.1");
    assert.equal(byApp(failing).packageVersions.dibkFtpbCommonAltinnApps, null);
    assert.equal(byApp(altinnStudioApps[2]).packageVersions.dibkFtpbCommonAltinnApps, "1.0.0");
});

const customPage = {
    data: {
        layout: [
            { id: "a", type: "Custom", tagName: "custom-field-data" },
            { id: "b", type: "Header" }
        ]
    }
};
const formPage = { data: { layout: [{ id: "c", type: "Group", textResourceBindings: { title: "resource.x.title" } }] } };

/**
 * Gitea serving the same repository for every app, from `files` (repository path to parsed content). A folder is
 * listed from the paths under it. Paths in `failing` answer 500, and paths in `broken` answer text that is not JSON.
 * Every requested URL is collected in the returned list.
 */
function stubRepository(files, { failing = [], broken = [] } = {}) {
    const urls = [];
    globalThis.fetch = async (url) => {
        const target = String(url);
        urls.push(target);
        const contents = target.match(/\/api\/v1\/repos\/[^/]+\/[^/]+\/contents\/(.+)\?ref=/);
        const filePath = contents ? decodeURIComponent(contents[1]) : target.split("/raw/branch/master/")[1];
        if (failing.includes(filePath)) {
            return { ok: false, status: 500, statusText: "Internal Server Error", text: async () => "" };
        }
        if (broken.includes(filePath)) {
            return { ok: true, status: 200, text: async () => "{ not json" };
        }
        if (contents) {
            const entries = Object.keys(files)
                .filter((path) => path.startsWith(`${filePath}/`))
                .map((path) => path.slice(filePath.length + 1))
                .map((rest) => (rest.includes("/") ? { name: rest.split("/")[0], type: "dir" } : { name: rest, type: "file" }));
            return entries.length
                ? { ok: true, status: 200, text: async () => JSON.stringify(entries) }
                : { ok: false, status: 404, text: async () => "" };
        }
        return filePath in files
            ? { ok: true, status: 200, text: async () => (typeof files[filePath] === "string" ? files[filePath] : JSON.stringify(files[filePath])) }
            : { ok: false, status: 404, text: async () => "" };
    };
    return urls;
}

const appEntry = (result, app) => result.find((entry) => entry.appOwner === app.appOwner && entry.appName === app.appName);
const namesOf = (layouts) => layouts?.map((layout) => layout.name);

test("splits an app's pages into display layouts with a custom component and form layouts without", async () => {
    stubRepository({
        "App/ui/layout-sets.json": { sets: [{ id: "form" }] },
        "App/ui/form/layouts/vedlegg.json": formPage,
        "App/ui/form/layouts/DisplayLayout.json": customPage,
        "App/ui/form/layouts/Oversendelse.json": formPage
    });

    const entry = appEntry(await getDisplayLayouts(), altinnStudioApps[0]);

    assert.deepEqual(entry.displayLayouts, [
        { name: "DisplayLayout", path: "App/ui/form/layouts/DisplayLayout.json", layoutSet: "form", layout: customPage }
    ]);
    assert.deepEqual(namesOf(entry.formLayouts), ["Oversendelse", "vedlegg"]);
    assert.deepEqual(entry.formLayouts[0], {
        name: "Oversendelse",
        path: "App/ui/form/layouts/Oversendelse.json",
        layoutSet: "form",
        layout: formPage
    });
});

test("reads the pages of every layout set, and nothing in a layouts folder but its .json files", async () => {
    const urls = stubRepository({
        "App/ui/layout-sets.json": { sets: [{ id: "form" }, { id: "eiendommer" }] },
        "App/ui/form/layouts/DisplayLayout.json": customPage,
        "App/ui/form/layouts/notes.txt": "not a page",
        "App/ui/form/layouts/old.json/Archived.json": customPage,
        "App/ui/eiendommer/layouts/Eiendommer.json": customPage
    });

    const entry = appEntry(await getDisplayLayouts(), altinnStudioApps[0]);

    assert.deepEqual(
        entry.displayLayouts.map((layout) => `${layout.layoutSet}/${layout.name}`),
        ["form/DisplayLayout", "eiendommer/Eiendommer"]
    );
    assert.deepEqual(entry.formLayouts, []);
    assert.ok(!urls.some((url) => url.endsWith("/layouts/old.json")), "a folder named like a page was fetched as one");
});

test("leaves the layout sets of the app's catalogued subforms to the subforms", async () => {
    const app = altinnStudioApps.find((candidate) => candidate.subForms?.length);
    const subformSet = `subform-${app.subForms[0].dataType}`;
    const urls = stubRepository({
        "App/ui/layout-sets.json": { sets: [{ id: "form" }, { id: subformSet }] },
        "App/ui/form/layouts/DisplayLayout.json": customPage,
        [`App/ui/${subformSet}/layouts/${app.subForms[0].dataType}.json`]: customPage
    });

    const entry = appEntry(await getDisplayLayouts(), app);

    assert.deepEqual(namesOf(entry.displayLayouts), ["DisplayLayout"]);
    assert.ok(entry.subForms[0].layout, "the subform still carries its layout");
    const ownUrls = urls.filter((url) => url.includes(`/repos/${app.appOwner}/${app.appName}/`));
    assert.ok(
        ownUrls.some((url) => url.includes("/contents/App/ui/form/layouts")),
        "the app's own set was not listed"
    );
    assert.ok(!ownUrls.some((url) => url.includes(`/contents/App/ui/${subformSet}/`)), "the subform's set was listed as the app's own");
});

test("reads App/ui/layouts for an app with no layout-sets.json", async () => {
    stubRepository({ "App/ui/layouts/DisplayLayout.json": customPage, "App/ui/layouts/Skjema.json": formPage });

    const entry = appEntry(await getDisplayLayouts(), altinnStudioApps[0]);

    assert.deepEqual(namesOf(entry.displayLayouts), ["DisplayLayout"]);
    assert.deepEqual(namesOf(entry.formLayouts), ["Skjema"]);
    assert.equal(entry.displayLayouts[0].layoutSet, null);
});

test("keeps an app's other pages when one page cannot be fetched or is not valid JSON", async () => {
    stubRepository(
        {
            "App/ui/layout-sets.json": { sets: [{ id: "form" }] },
            "App/ui/form/layouts/A.json": customPage,
            "App/ui/form/layouts/B.json": customPage,
            "App/ui/form/layouts/C.json": formPage
        },
        { failing: ["App/ui/form/layouts/A.json"], broken: ["App/ui/form/layouts/C.json"] }
    );

    const result = await getDisplayLayouts();

    assert.deepEqual(namesOf(appEntry(result, altinnStudioApps[0]).displayLayouts), ["B"]);
    assert.deepEqual(appEntry(result, altinnStudioApps[0]).formLayouts, []);
    assert.equal(result.length, altinnStudioApps.length, "every app still has a page to show");
});

test("keeps an app's other layout sets when one set's folder cannot be listed", async () => {
    stubRepository(
        {
            "App/ui/layout-sets.json": { sets: [{ id: "form" }, { id: "broken" }, { id: "missing" }] },
            "App/ui/form/layouts/DisplayLayout.json": customPage,
            "App/ui/broken/layouts/Other.json": customPage
        },
        { failing: ["App/ui/broken/layouts"] }
    );

    const entry = appEntry(await getDisplayLayouts(), altinnStudioApps[0]);

    assert.deepEqual(namesOf(entry.displayLayouts), ["DisplayLayout"]);
});

test("keeps an app that has form pages but no display layout", async () => {
    stubRepository({ "App/ui/layout-sets.json": { sets: [{ id: "form" }] }, "App/ui/form/layouts/Skjema.json": formPage });

    const entry = appEntry(await getDisplayLayouts(), altinnStudioApps[0]);

    assert.deepEqual(entry.displayLayouts, []);
    assert.deepEqual(namesOf(entry.formLayouts), ["Skjema"]);
});

test("leaves out an app none of whose pages could be read, or whose layout-sets.json cannot be read", async () => {
    stubRepository({ "App/ui/layout-sets.json": { sets: [{ id: "form" }] } }, { failing: [] });
    assert.deepEqual(await getDisplayLayouts(), []);

    // The pages an app without layout-sets.json would have are there, so reading the failure as "no file" would show.
    stubRepository({ "App/ui/layouts/DisplayLayout.json": customPage }, { failing: ["App/ui/layout-sets.json"] });
    assert.deepEqual(await getDisplayLayouts(), [], "an unreadable layout-sets.json is not the same as none");
});

test("counts a page as a display layout only for a custom component with a tag name", () => {
    assert.equal(hasCustomComponent(customPage), true);
    assert.equal(hasCustomComponent(formPage), false);
    assert.equal(hasCustomComponent({ data: { layout: [{ id: "a", type: "Custom" }] } }), false);
    assert.equal(hasCustomComponent({ data: {} }), false);
    assert.equal(hasCustomComponent(null), false);
});

const pages = { "App/ui/layout-sets.json": { sets: [{ id: "form" }] }, "App/ui/form/layouts/DisplayLayout.json": customPage };

test("carries every option list in App/options, named as optionsId names it", async () => {
    const plantype = [{ value: "34", label: "resource.plantype.omraade" }];
    const kommune = [{ value: "9999", label: "Testkommune" }];
    const urls = stubRepository({
        ...pages,
        "App/options/plantype.json": plantype,
        "App/options/kommune.json": kommune,
        "App/options/readme.md": "not a list",
        "App/options/old.json/archived.json": []
    });

    const entry = appEntry(await getDisplayLayouts(), altinnStudioApps[0]);

    assert.deepEqual(entry.optionLists, [
        { id: "kommune", path: "App/options/kommune.json", options: kommune },
        { id: "plantype", path: "App/options/plantype.json", options: plantype }
    ]);
    assert.ok(
        !urls.some((url) => url.includes("/raw/branch/master/App/options/old.json") || url.endsWith("/readme.md")),
        "only .json files are fetched"
    );
});

test("carries the footer's items", async () => {
    const items = [{ type: "Link", icon: "information", title: "general.accessibility", target: "general.accessibility_url" }];
    stubRepository({ ...pages, "App/ui/footer.json": { footer: items } });

    assert.deepEqual(appEntry(await getDisplayLayouts(), altinnStudioApps[0]).footer, items);
});

test("carries the text resource keys the process names, each once", async () => {
    const bpmn = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:altinn="http://altinn.no/process">
  <bpmn:process id="Process_1">
    <bpmn:serviceTask id="Task_1"><bpmn:extensionElements><altinn:taskExtension>
      <altinn:pdfConfig><altinn:filenameTextResourceKey>altinn.formPdfFileName</altinn:filenameTextResourceKey></altinn:pdfConfig>
    </altinn:taskExtension></bpmn:extensionElements></bpmn:serviceTask>
    <bpmn:serviceTask id="Task_2"><bpmn:extensionElements><altinn:taskExtension>
      <altinn:pdfConfig><altinn:filenameTextResourceKey>
        altinn.vedleggFileName
      </altinn:filenameTextResourceKey></altinn:pdfConfig>
      <altinn:pdfConfig><altinn:filenameTextResourceKey>altinn.formPdfFileName</altinn:filenameTextResourceKey></altinn:pdfConfig>
      <altinn:pdfConfig><altinn:filenameTextResourceKey></altinn:filenameTextResourceKey></altinn:pdfConfig>
    </altinn:taskExtension></bpmn:extensionElements></bpmn:serviceTask>
  </bpmn:process>
</bpmn:definitions>`;
    stubRepository({ ...pages, "App/config/process/process.bpmn": bpmn });

    assert.deepEqual(appEntry(await getDisplayLayouts(), altinnStudioApps[0]).processTextResourceKeys, [
        "altinn.formPdfFileName",
        "altinn.vedleggFileName"
    ]);
});

test("answers no option lists and no footer for an app that has neither", async () => {
    stubRepository(pages);

    const entry = appEntry(await getDisplayLayouts(), altinnStudioApps[0]);

    assert.deepEqual(entry.optionLists, []);
    assert.equal(entry.footer, null);
    assert.equal(entry.processTextResourceKeys, null);
});

test("keeps an app's other option lists when one cannot be fetched, is not valid JSON or is not a list", async () => {
    stubRepository(
        {
            ...pages,
            "App/options/a.json": [{ value: "a", label: "A" }],
            "App/options/b.json": [],
            "App/options/c.json": [],
            "App/options/d.json": { value: "d" }
        },
        { failing: ["App/options/b.json"], broken: ["App/options/c.json"] }
    );

    const entry = appEntry(await getDisplayLayouts(), altinnStudioApps[0]);

    assert.deepEqual(
        entry.optionLists.map((list) => list.id),
        ["a"]
    );
});

test("keeps the app and its layouts when its option lists or footer cannot be read", async () => {
    stubRepository({ ...pages, "App/options/a.json": [], "App/ui/footer.json": { notFooter: [] } }, { failing: ["App/options"] });
    let entry = appEntry(await getDisplayLayouts(), altinnStudioApps[0]);
    assert.deepEqual(entry.optionLists, []);
    assert.equal(entry.footer, null, "a footer.json with no footer list");
    assert.deepEqual(namesOf(entry.displayLayouts), ["DisplayLayout"]);

    stubRepository({ ...pages, "App/ui/footer.json": { footer: [] } }, { failing: ["App/ui/footer.json"] });
    entry = appEntry(await getDisplayLayouts(), altinnStudioApps[0]);
    assert.equal(entry.footer, null, "a footer.json that cannot be fetched");
    assert.deepEqual(namesOf(entry.displayLayouts), ["DisplayLayout"]);

    stubRepository({ ...pages, "App/config/process/process.bpmn": "<bpmn/>" }, { failing: ["App/config/process/process.bpmn"] });
    entry = appEntry(await getDisplayLayouts(), altinnStudioApps[0]);
    assert.equal(entry.processTextResourceKeys, null, "a process.bpmn that cannot be fetched");
    assert.deepEqual(namesOf(entry.displayLayouts), ["DisplayLayout"]);
});
