// Dependencies
import { createTestmotorClient } from "@arkitektum/ftpb-testmotor-client";

// Local functions
import { cacheTtlMs, requestTimeoutMs } from "./settings.mjs";
import { isTransientError, noteTransientFailure } from "./cache.mjs";

/**
 * The FtPB testmotor, which is where the main form and subform example data comes from.
 *
 * The client itself lives in `@arkitektum/ftpb-testmotor-client`, shared with altinn-studio-api-tools, which reads the same endpoints. See that package for what it does and refuses to do: which entries it drops, why the files are not sorted, and how long an answer is reused.
 *
 * What is left here is the part that is this repository's own: where the testmotor lives, and the functions the rest of the code calls.
 */

/** Where the testmotor lives when nothing says otherwise. Overridable so a test, or a local instance, can be pointed at instead. */
const DEFAULT_TESTMOTOR_URL = "https://testmotor.ft-test.dibk.no";

// The base url is given as a function, so it is read on every request rather than once at import. That is what lets a test move the host between cases.
// The cache and the timeout are read once, when this module is first imported, which the entry points do only after loading dotenv. They are the same settings the rest of the API uses, so CACHE_TTL_MS=0 turns off the client's cache too, and an edit on the testmotor shows as soon as the endpoints ask again.
const client = createTestmotorClient({
    baseUrl: () => process.env.TESTMOTOR_URL?.trim() || DEFAULT_TESTMOTOR_URL,
    cacheTtlMs: cacheTtlMs(),
    timeoutMs: requestTimeoutMs()
});

/**
 * Passes a failure on, first noting it if it may not happen again, so an endpoint does not cache an answer that is
 * missing this app's examples only because the testmotor had a bad moment. Attached per call rather than inside the
 * client, because the client shares one request between callers and each caller's own cached call has to hear of it.
 *
 * @template T
 * @param {Promise<T>} request
 * @returns {Promise<T>}
 */
function noteIfTransient(request) {
    return request.catch((error) => {
        if (isTransientError(error)) noteTransientFailure();
        throw error;
    });
}

/** Forgets everything read so far. Only the tests need this. */
export function clearTestmotorCache() {
    client.clearCache();
}

/**
 * The id the testmotor knows a catalogue app by: `{org}/{appName}`, as Altinn names it.
 *
 * The org is part of it because the app name alone is not unique there: `dibk/et-v4` and `hb/et-v4` are different apps.
 *
 * @param {{appOwner: string, appName: string}} app - A catalogue entry.
 * @returns {string} E.g. "dibk/fa-v5".
 */
export function testmotorAppId(app) {
    return `${app.appOwner}/${app.appName}`;
}

/**
 * The apps the testmotor holds example data for, each with the data type its main form is filed under.
 *
 * Note that `mainFormId` is not unique: `dibk/varselplanoppstart-v3` and `dibk/varselplanoppstart-v4` are both filed under `Planvarsel` and hold different data. The app id is the key that identifies example data; the data type alone does not.
 *
 * @returns {Promise<Array<{appId: string, org: string, appName: string, mainFormId: string, supportsNynorsk: boolean}>>} The apps, in the order the testmotor answers them. `supportsNynorsk` says whether the app also keeps Nynorsk main form examples.
 * @throws {Error} If the testmotor could not be reached or did not answer a list.
 */
export function fetchTestmotorApps() {
    return noteIfTransient(client.fetchApps());
}

/**
 * One app's example form files, in the order the testmotor answers them.
 *
 * @param {string} appId - The app to fetch example files for, as `testmotorAppId` gives it, e.g. "dibk/fa-v5".
 * @param {{lang?: "nb"|"nn"}} [options] - Which language's files. Bokmål without one. Asked for Nynorsk, an app with none answers nothing rather than its Bokmål files.
 * @returns {Promise<Array<{name: string, contents: string}>>} The example files. Empty when the testmotor holds none for this app in that language.
 * @throws {Error} If the testmotor could not be reached or did not answer a list.
 */
export function fetchTestmotorFormXml(appId, options) {
    return noteIfTransient(client.fetchFormXml(appId, options));
}

/**
 * One subform's predefined example files as one app holds them, in the order the testmotor lists them.
 *
 * The app matters and not only the data type: the testmotor files subform examples per app, and DispensasjonssoeknadDataV1 holds different files under disp-v1 and fts-v1.
 *
 * @param {string} appId - The app that declares the subform, as `testmotorAppId` gives it, e.g. "dibk/disp-v1".
 * @param {string} dataType - The subform's data type, e.g. "DispensasjonssoeknadDataV1".
 * @returns {Promise<Array<{name: string, contents: string}>>} The example files, named without the `.xml`. Empty when the app holds none for this data type.
 * @throws {Error} If the testmotor could not be reached, or a file could not be downloaded. The message names the file.
 */
export function fetchTestmotorSubformXml(appId, dataType) {
    return noteIfTransient(client.fetchSubformXml(appId, dataType));
}
