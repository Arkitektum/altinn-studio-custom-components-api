import assert from "node:assert/strict";
import { test } from "node:test";

import { clearTestmotorCache, fetchTestmotorApps, fetchTestmotorFormXml, testmotorAppId } from "./testmotorClient.mjs";
import { createCachedFunction } from "./cache.mjs";

const DEFAULT_URL = "https://testmotor.ft-test.dibk.no";

/**
 * Replaces the global fetch for the duration of one test, and clears the client's cache either side of it so tests
 * cannot see each other's answers.
 *
 * @param {import("node:test").TestContext} t
 * @param {(url: string, callCount: number) => any} responder - Returns the response, or throws to fail the request.
 * @returns {string[]} The urls requested so far, appended to as the test runs.
 */
function stubFetch(t, responder) {
    const originalFetch = globalThis.fetch;
    const originalUrl = process.env.TESTMOTOR_URL;
    const urls = [];

    clearTestmotorCache();
    globalThis.fetch = async (url) => {
        urls.push(url);
        return responder(url, urls.length);
    };

    t.after(() => {
        globalThis.fetch = originalFetch;
        if (originalUrl === undefined) {
            delete process.env.TESTMOTOR_URL;
        } else {
            process.env.TESTMOTOR_URL = originalUrl;
        }
        clearTestmotorCache();
    });

    return urls;
}

/**
 * A successful JSON response, as much of one as the client touches.
 *
 * @param {unknown} body
 * @returns {{ ok: boolean, status: number, statusText: string, json: () => Promise<unknown>, text: () => Promise<string> }}
 */
function jsonResponse(body) {
    return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => body,
        text: async () => JSON.stringify(body)
    };
}

/**
 * A failed response.
 *
 * @param {number} status
 * @param {string} statusText
 * @param {string} [body]
 */
function errorResponse(status, statusText, body = "") {
    return {
        ok: false,
        status,
        statusText,
        json: async () => {
            throw new Error("not json");
        },
        text: async () => body
    };
}

/** What the testmotor answers for /api/altinn-app, trimmed to the shape and the cases that matter. */
const APPS = [
    { appId: "dibk/an-v2", org: "dibk", appName: "an-v2", mainFormId: "AN", supportsNynorsk: false },
    { appId: "dibk/varselplanoppstart-v3", org: "dibk", appName: "varselplanoppstart-v3", mainFormId: "Planvarsel", supportsNynorsk: false },
    { appId: "dibk/varselplanoppstart-v4", org: "dibk", appName: "varselplanoppstart-v4", mainFormId: "Planvarsel", supportsNynorsk: false },
    { appId: "dibk/fa-v5", org: "dibk", appName: "fa-v5", mainFormId: "FA", supportsNynorsk: false },
    {
        appId: "dat/byggesak-samtykke-v3",
        org: "dat",
        appName: "byggesak-samtykke-v3",
        mainFormId: "ArbeidstilsynetSamtykkeSoknad",
        supportsNynorsk: true
    }
];

/**
 * What the testmotor answers for /api/xml/{org}/{appName}: the files wrapped with the language they are in.
 *
 * @param {Array<Object>} files
 */
function xmlAnswer(files) {
    return { lang: "nb", isFallback: false, files };
}

/**
 * The files the testmotor answers for /api/xml/dibk/fa-v5: bare stems, no extension, no ordering prefix, in the share's own
 * order. "Maksimumsversjon" arriving before "Minimumsversjon" is the case that catches a stray sort, and
 * "Automatiseringskrav" last is the case that catches an alphabetical one.
 */
const FA_V5_FILES = [
    { name: "Standard", contents: "<ferdigattest>standard</ferdigattest>" },
    { name: "Maksimumsversjon", contents: "<ferdigattest>maks</ferdigattest>" },
    { name: "Minimumsversjon", contents: "<ferdigattest>min</ferdigattest>" },
    { name: "Automatiseringskrav", contents: "<ferdigattest>auto</ferdigattest>" }
];

test("lists the apps the testmotor holds, with the data type each main form is filed under", async (t) => {
    stubFetch(t, () => jsonResponse(APPS));

    assert.deepEqual(await fetchTestmotorApps(), APPS);
});

test("keeps two apps sharing one data type apart", async (t) => {
    // The reason the client is keyed on the app id at all: varselplanoppstart-v3 and varselplanoppstart-v4 are both
    // filed under Planvarsel and hold different data, so collapsing them onto the data type loses one of them.
    stubFetch(t, () => jsonResponse(APPS));

    const apps = await fetchTestmotorApps();
    const filedUnderPlanvarsel = apps.filter((app) => app.mainFormId === "Planvarsel").map((app) => app.appId);
    assert.deepEqual(filedUnderPlanvarsel, ["dibk/varselplanoppstart-v3", "dibk/varselplanoppstart-v4"]);
});

test("drops an app entry that names no app or no data type", async (t) => {
    stubFetch(t, () =>
        jsonResponse([
            { appId: "dibk/an-v2", mainFormId: "AN" },
            { appId: "dibk/ghost-v1" },
            { mainFormId: "GHOST" },
            { appId: "", mainFormId: "GHOST" },
            { appId: "dibk/ghost-v2", mainFormId: "" },
            { appId: "ghost-v3", mainFormId: "GHOST" },
            { appId: 42, mainFormId: "GHOST" },
            null
        ])
    );

    assert.deepEqual(await fetchTestmotorApps(), [{ appId: "dibk/an-v2", org: "dibk", appName: "an-v2", mainFormId: "AN", supportsNynorsk: false }]);
});

test("requests the two documented endpoints, with each part of the app id encoded", async (t) => {
    const urls = stubFetch(t, (url) => jsonResponse(url.includes("/api/xml/") ? xmlAnswer(FA_V5_FILES) : APPS));

    await fetchTestmotorApps();
    await fetchTestmotorFormXml("dibk/fa-v5");
    await fetchTestmotorFormXml("owner/app v1");

    assert.deepEqual(urls, [`${DEFAULT_URL}/api/altinn-app`, `${DEFAULT_URL}/api/xml/dibk/fa-v5`, `${DEFAULT_URL}/api/xml/owner/app%20v1`]);
});

test("asks for Nynorsk files when told to, and answers none when the testmotor has only Bokmål", async (t) => {
    const urls = stubFetch(t, (url) =>
        jsonResponse(
            url.includes("byggesak-samtykke-v3")
                ? { lang: "nn", isFallback: false, files: [{ name: "Standard_nn", contents: "<x/>" }] }
                : { lang: "nb", isFallback: false, files: FA_V5_FILES }
        )
    );

    assert.deepEqual(await fetchTestmotorFormXml("dat/byggesak-samtykke-v3", { lang: "nn" }), [{ name: "Standard_nn", contents: "<x/>" }]);
    assert.deepEqual(await fetchTestmotorFormXml("dibk/fa-v5", { lang: "nn" }), []);
    assert.deepEqual(urls, [`${DEFAULT_URL}/api/xml/dat/byggesak-samtykke-v3?lang=nn`, `${DEFAULT_URL}/api/xml/dibk/fa-v5?lang=nn`]);
});

test("names a catalogue app the way the testmotor does, org first", () => {
    assert.equal(testmotorAppId({ appOwner: "dibk", appName: "fa-v5" }), "dibk/fa-v5");
    assert.equal(testmotorAppId({ appOwner: "hb", appName: "et-v4" }), "hb/et-v4");
});

test("keeps the order the testmotor answers files in, rather than sorting the stems", async (t) => {
    stubFetch(t, () => jsonResponse(xmlAnswer(FA_V5_FILES)));

    const names = (await fetchTestmotorFormXml("dibk/fa-v5")).map((file) => file.name);
    assert.deepEqual(names, ["Standard", "Maksimumsversjon", "Minimumsversjon", "Automatiseringskrav"]);
});

test("leaves a file name as the bare stem it arrives as", async (t) => {
    // The share's "01_Maksimumsversjon.xml" arrives with both the prefix and the extension already stripped. The
    // client passes that through untouched; deciding what to label or key it as is the caller's problem.
    stubFetch(t, () => jsonResponse(xmlAnswer(FA_V5_FILES)));

    const [, maksimum] = await fetchTestmotorFormXml("dibk/fa-v5");
    assert.equal(maksimum.name, "Maksimumsversjon");
    assert.equal(maksimum.contents, "<ferdigattest>maks</ferdigattest>");
});

test("drops a file with no name and one with no contents", async (t) => {
    stubFetch(t, () =>
        jsonResponse(
            xmlAnswer([
                { name: "Standard", contents: "<x/>" },
                { name: "", contents: "<x/>" },
                { contents: "<x/>" },
                { name: "Tom", contents: "" },
                { name: "Mangler" },
                { name: "Feiltype", contents: 42 },
                null
            ])
        )
    );

    assert.deepEqual(await fetchTestmotorFormXml("dibk/fa-v5"), [{ name: "Standard", contents: "<x/>" }]);
});

test("answers an empty list for an app the testmotor holds nothing for", async (t) => {
    // Distinct from a failure: this is a real answer, and the caller has to be able to tell them apart.
    stubFetch(t, () => jsonResponse(xmlAnswer([])));

    assert.deepEqual(await fetchTestmotorFormXml("dibk/hoeringettersynuttalelse-v2"), []);
});

test("reuses one request for repeated calls", async (t) => {
    const urls = stubFetch(t, () => jsonResponse(xmlAnswer(FA_V5_FILES)));

    await fetchTestmotorFormXml("dibk/fa-v5");
    await fetchTestmotorFormXml("dibk/fa-v5");

    assert.equal(urls.length, 1);
});

test("caches each app separately", async (t) => {
    const urls = stubFetch(t, (url) => jsonResponse(xmlAnswer(url.endsWith("fa-v5") ? FA_V5_FILES : [{ name: "Standard", contents: "<an/>" }])));

    const fa = await fetchTestmotorFormXml("dibk/fa-v5");
    const an = await fetchTestmotorFormXml("dibk/an-v2");

    assert.equal(urls.length, 2);
    assert.equal(fa.length, 4);
    assert.deepEqual(an, [{ name: "Standard", contents: "<an/>" }]);
});

test("shares one request between concurrent callers", async (t) => {
    const urls = stubFetch(t, async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return jsonResponse(xmlAnswer(FA_V5_FILES));
    });

    const [first, second] = await Promise.all([fetchTestmotorFormXml("dibk/fa-v5"), fetchTestmotorFormXml("dibk/fa-v5")]);

    assert.equal(urls.length, 1);
    assert.deepEqual(first, second);
});

test("does not cache a failure, so the next call tries again", async (t) => {
    // A five-minute cache over a rejection would let a moment of the host being down outlast the outage.
    const urls = stubFetch(t, (url, callCount) => {
        if (callCount === 1) {
            throw new TypeError("fetch failed");
        }
        return jsonResponse(xmlAnswer(FA_V5_FILES));
    });

    await assert.rejects(() => fetchTestmotorFormXml("dibk/fa-v5"), /could not be reached/);
    assert.equal((await fetchTestmotorFormXml("dibk/fa-v5")).length, 4);
    assert.equal(urls.length, 2);
});

test("names the url and the status when the testmotor answers an error", async (t) => {
    stubFetch(t, () => errorResponse(503, "Service Unavailable", "upstream share unavailable"));

    await assert.rejects(
        () => fetchTestmotorApps(),
        (error) => {
            assert.match(error.message, /\/api\/altinn-app answered 503 Service Unavailable/);
            assert.match(error.message, /upstream share unavailable/);
            return true;
        }
    );
});

test("names the url when the testmotor cannot be reached at all", async (t) => {
    stubFetch(t, () => {
        throw new TypeError("fetch failed");
    });

    await assert.rejects(
        () => fetchTestmotorFormXml("dibk/fa-v5"),
        (error) => {
            assert.match(error.message, /testmotor\.ft-test\.dibk\.no\/api\/xml\/dibk\/fa-v5 could not be reached: fetch failed/);
            assert.ok(error.cause instanceof TypeError);
            return true;
        }
    );
});

test("tells the endpoint's cache not to keep an answer the testmotor failed to give for a passing reason", async (t) => {
    stubFetch(t, (url, count) => (count === 1 ? errorResponse(503, "Service Unavailable") : jsonResponse(xmlAnswer(FA_V5_FILES))));
    let calls = 0;
    // What the getters do: catch one app's failure and answer the rest.
    const cached = createCachedFunction(async () => {
        calls += 1;
        return fetchTestmotorFormXml("dibk/fa-v5").catch(() => []);
    });

    assert.deepEqual(await cached(), []);
    assert.equal((await cached()).length, FA_V5_FILES.length);
    assert.equal(calls, 2);
});

test("lets the endpoint's cache keep an answer the testmotor refused for good", async (t) => {
    stubFetch(t, () => errorResponse(400, "Bad Request"));
    let calls = 0;
    const cached = createCachedFunction(async () => {
        calls += 1;
        return fetchTestmotorFormXml("dibk/fa-v5").catch(() => []);
    });

    await cached();
    await cached();
    assert.equal(calls, 1);
});

test("throws when an endpoint answers something other than it should", async (t) => {
    stubFetch(t, () => jsonResponse({ error: "nope" }));

    await assert.rejects(() => fetchTestmotorApps(), /\/api\/altinn-app did not answer a list\./);
    await assert.rejects(() => fetchTestmotorFormXml("dibk/fa-v5"), /\/api\/xml\/dibk\/fa-v5 did not answer an object with a list of files\./);
});

test("throws when a response is not JSON", async (t) => {
    stubFetch(t, () => ({
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => {
            throw new SyntaxError("Unexpected token < in JSON at position 0");
        },
        text: async () => "<html>login</html>"
    }));

    await assert.rejects(() => fetchTestmotorApps(), /\/api\/altinn-app did not answer JSON: Unexpected token/);
});

test("reads the base url from TESTMOTOR_URL, trailing slash and all", async (t) => {
    const urls = stubFetch(t, () => jsonResponse(APPS));
    process.env.TESTMOTOR_URL = "http://localhost:5005/";

    await fetchTestmotorApps();

    assert.deepEqual(urls, ["http://localhost:5005/api/altinn-app"]);
});

test("falls back to the hosted testmotor when TESTMOTOR_URL is blank", async (t) => {
    const urls = stubFetch(t, () => jsonResponse(APPS));
    process.env.TESTMOTOR_URL = "   ";

    await fetchTestmotorApps();

    assert.deepEqual(urls, [`${DEFAULT_URL}/api/altinn-app`]);
});

/**
 * A copy of this module built afresh, after the given settings are in place, since the client reads them once when it is created.
 *
 * @param {import("node:test").TestContext} t
 * @param {Record<string, string>} env
 */
async function freshClient(t, env) {
    const originals = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
    Object.assign(process.env, env);
    t.after(() => {
        for (const [name, value] of Object.entries(originals)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    });
    return import(`./testmotorClient.mjs?fresh=${Math.random()}`);
}

test("hands CACHE_TTL_MS to the client, so zero stops it reusing answers", async (t) => {
    const urls = stubFetch(t, () => jsonResponse([]));
    const fresh = await freshClient(t, { CACHE_TTL_MS: "0" });

    await fresh.fetchTestmotorApps();
    await fresh.fetchTestmotorApps();

    assert.equal(urls.length, 2, "with reuse off, each call should reach the testmotor");
});

test("hands REQUEST_TIMEOUT_MS to the client, so a testmotor that never answers is given up on", async (t) => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (url, init) =>
        new Promise((resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal.reason), { once: true });
        });
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    const fresh = await freshClient(t, { REQUEST_TIMEOUT_MS: "20" });

    await assert.rejects(() => fresh.fetchTestmotorApps(), /did not answer within 20 ms/);
});
