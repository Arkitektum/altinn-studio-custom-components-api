import assert from "node:assert/strict";
import { test } from "node:test";

import { compareCatalogueWithTestmotor, subformKey } from "./catalogueDrift.mjs";
import altinnStudioApps from "../data/altinnStudioApps.mjs";

/**
 * A catalogue small enough to reason about, holding every case that matters: an app both lists know, two apps
 * sharing a data type, an app only disk has, an app neither has, and an app with a subform.
 */
const catalogue = [
    { appOwner: "dibk", appName: "an-v2", dataType: "AN" },
    { appOwner: "dibk", appName: "varselplanoppstartuttalelse-v3", dataType: "Planuttalelse" },
    { appOwner: "dibk", appName: "varselplanoppstartuttalelse-v4", dataType: "Planuttalelse" },
    { appOwner: "dibk", appName: "fa-v5", dataType: "FA" },
    { appOwner: "dibk", appName: "hoeringettersynuttalelse-v2", dataType: "HoeringOgOffentligEttersynUttalelse" },
    { appOwner: "dibk", appName: "ts-v1", dataType: "TS" },
    {
        appOwner: "dibk",
        appName: "es-v2",
        dataType: "ES",
        subForms: [{ appName: "gjennomfoeringsplan-v7", dataType: "GjennomfoeringsplanDataV7" }]
    }
];

const testmotorApps = [
    { appId: "dibk/an-v2", mainFormId: "AN" },
    { appId: "dibk/varselplanoppstartuttalelse-v3", mainFormId: "Planuttalelse" },
    { appId: "dibk/varselplanoppstartuttalelse-v4", mainFormId: "Planuttalelse" },
    { appId: "dibk/fa-v5", mainFormId: "FA" },
    { appId: "dibk/es-v2", mainFormId: "ES" },
    { appId: "dibk/varselplanoppstart-v4", mainFormId: "Planvarsel" }
];

/**
 * Runs the comparison over the fixtures, with anything the test cares about overridden.
 *
 * @param {Object} [overrides]
 * @returns {Object}
 */
function compare(overrides = {}) {
    return compareCatalogueWithTestmotor({
        catalogue,
        testmotorApps,
        formDataTypesOnDisk: new Set(["HoeringOgOffentligEttersynUttalelse"]),
        subformFileCounts: new Map([[subformKey("dibk/es-v2", "GjennomfoeringsplanDataV7"), 1]]),
        ...overrides
    });
}

/**
 * The source recorded for one app.
 *
 * @param {Object} drift
 * @param {string} appName
 * @returns {string|undefined}
 */
function sourceFor(drift, appName) {
    return drift.coverage.find((entry) => entry.appName === appName)?.source;
}

test("names an app the testmotor holds that the catalogue does not", () => {
    assert.deepEqual(compare().unknownToCatalogue, [{ appId: "dibk/varselplanoppstart-v4", mainFormId: "Planvarsel" }]);
});

test("names another org's app of the same name as unknown, and credits it to nothing in the catalogue", () => {
    // The testmotor holds hb/et-v4 as well as dibk/et-v4. Matched on the app name alone, hb/fa-v5 would pass for dibk/fa-v5.
    const drift = compare({
        testmotorApps: [
            { appId: "hb/fa-v5", mainFormId: "Ferdigattest" },
            { appId: "hb/es-v2", mainFormId: "ES" }
        ]
    });

    assert.deepEqual(
        drift.unknownToCatalogue.map((app) => app.appId),
        ["hb/fa-v5", "hb/es-v2"]
    );
    assert.equal(sourceFor(drift, "fa-v5"), "none");
    assert.deepEqual(drift.disagreements, []);
    assert.equal(drift.subformCoverage[0].source, "none");
});

test("says where each app's examples come from", () => {
    const drift = compare();

    assert.equal(sourceFor(drift, "an-v2"), "testmotor");
    assert.equal(sourceFor(drift, "hoeringettersynuttalelse-v2"), "disk");
    assert.equal(sourceFor(drift, "ts-v1"), "none");
});

test("gives every catalogue app exactly one coverage entry", () => {
    const drift = compare();

    assert.equal(drift.coverage.length, catalogue.length);
    assert.equal(new Set(drift.coverage.map((entry) => entry.appName)).size, catalogue.length);
});

test("does not credit a disk folder that two apps claim", () => {
    // A folder named Planuttalelse cannot say whether it is varselplanoppstartuttalelse-v3's or -v4's, so it counts
    // for neither. That is the rule getJsonExampleData applies, so this report matches what the dashboard shows.
    const drift = compare({
        testmotorApps: [{ appId: "dibk/an-v2", mainFormId: "AN" }],
        formDataTypesOnDisk: new Set(["Planuttalelse"])
    });

    assert.equal(sourceFor(drift, "varselplanoppstartuttalelse-v3"), "none");
    assert.equal(sourceFor(drift, "varselplanoppstartuttalelse-v4"), "none");
});

test("credits a disk folder only one app claims", () => {
    const drift = compare({
        testmotorApps: [],
        formDataTypesOnDisk: new Set(["TS"])
    });

    assert.equal(sourceFor(drift, "ts-v1"), "disk");
});

test("reports the two filing one app under different data types", () => {
    // The finding that would actually break something: the catalogue's data type is where the dashboard looks, and
    // the testmotor's is where the examples arrive.
    const drift = compare({
        testmotorApps: [{ appId: "dibk/fa-v5", mainFormId: "Ferdigattest" }]
    });

    assert.deepEqual(drift.disagreements, [{ appOwner: "dibk", appName: "fa-v5", catalogue: "FA", testmotor: "Ferdigattest" }]);
});

test("finds no disagreement when the two agree", () => {
    assert.deepEqual(compare().disagreements, []);
});

test("credits a subform to the testmotor under an app it holds files for", () => {
    assert.deepEqual(compare().subformCoverage, [
        { appName: "es-v2", subformAppName: "gjennomfoeringsplan-v7", dataType: "GjennomfoeringsplanDataV7", source: "testmotor" }
    ]);
});

test("names a declared subform with no example file under an app declaring it", () => {
    const drift = compare({ subformFileCounts: new Map([[subformKey("dibk/es-v2", "GjennomfoeringsplanDataV7"), 0]]) });

    assert.deepEqual(drift.subformCoverage, [
        { appName: "es-v2", subformAppName: "gjennomfoeringsplan-v7", dataType: "GjennomfoeringsplanDataV7", source: "none" }
    ]);
});

test("gives a subform an entry under each app declaring it, since each holds its own files", () => {
    // The testmotor files subform examples per app, so one parent can have them while another does not.
    const gjennomfoeringsplan = { appName: "gjennomfoeringsplan-v7", dataType: "GjennomfoeringsplanDataV7" };
    const drift = compare({
        catalogue: [...catalogue, { appOwner: "dibk", appName: "fa-v5", dataType: "FA", subForms: [gjennomfoeringsplan] }]
    });

    assert.deepEqual(
        drift.subformCoverage.map((entry) => [entry.appName, entry.source]),
        [
            ["es-v2", "testmotor"],
            ["fa-v5", "none"]
        ]
    );
});

test("does not credit a subform under an app the testmotor does not hold", () => {
    // getJsonExampleData asks nothing for such an app, so whatever a count says, the dashboard shows nothing.
    const drift = compare({ testmotorApps: [{ appId: "dibk/an-v2", mainFormId: "AN" }] });

    assert.equal(drift.subformCoverage[0].source, "none");
});

test("says so when a subform could not be checked, rather than calling it missing", () => {
    const drift = compare({ subformErrors: new Map([[subformKey("dibk/es-v2", "GjennomfoeringsplanDataV7"), "answered 500"]]) });

    assert.deepEqual(drift.subformCoverage, [
        {
            appName: "es-v2",
            subformAppName: "gjennomfoeringsplan-v7",
            dataType: "GjennomfoeringsplanDataV7",
            source: "error",
            error: "answered 500"
        }
    ]);
});

test("covers every subform an app declares, with no list of subforms to narrow it", () => {
    // DispensasjonssoeknadDataV1 is declared here and nowhere else, so nothing but the declaration can put it in.
    const drift = compare({
        catalogue: [
            ...catalogue,
            {
                appOwner: "dibk",
                appName: "disp-v1",
                dataType: "DS",
                subForms: [{ appName: "dispensasjonssoeknad-v1", dataType: "DispensasjonssoeknadDataV1" }]
            }
        ]
    });

    assert.deepEqual(
        drift.subformCoverage.map((entry) => [entry.appName, entry.dataType]),
        [
            ["es-v2", "GjennomfoeringsplanDataV7"],
            ["disp-v1", "DispensasjonssoeknadDataV1"]
        ]
    );
});

test("copes with a testmotor that answered nothing", () => {
    const drift = compare({ testmotorApps: [] });

    assert.deepEqual(drift.unknownToCatalogue, []);
    assert.deepEqual(drift.disagreements, []);
    assert.ok(drift.coverage.every((entry) => entry.source !== "testmotor"));
});

test("runs over the real catalogue without losing or duplicating an app", () => {
    // Fixtures cannot go wrong the way the real catalogue does: three of its data types are claimed twice.
    const drift = compareCatalogueWithTestmotor({
        catalogue: altinnStudioApps,
        testmotorApps: [],
        formDataTypesOnDisk: new Set(),
        subformFileCounts: new Map()
    });

    assert.equal(drift.coverage.length, altinnStudioApps.length);
    assert.equal(new Set(drift.coverage.map((entry) => `${entry.appOwner}/${entry.appName}`)).size, altinnStudioApps.length);
});

test("covers every subform the real catalogue declares, once under each app declaring it", () => {
    const drift = compareCatalogueWithTestmotor({
        catalogue: altinnStudioApps,
        testmotorApps: [],
        formDataTypesOnDisk: new Set(),
        subformFileCounts: new Map()
    });
    const declared = altinnStudioApps.flatMap((app) => (app.subForms ?? []).map((subForm) => subformKey(app.appName, subForm.dataType)));

    assert.ok(declared.length > 0, "expected the catalogue to declare at least one subform");
    assert.deepEqual(
        drift.subformCoverage.map((entry) => subformKey(entry.appName, entry.dataType)),
        declared
    );
});
