// Dependencies
import path from "node:path";

// Data
import altinnStudioApps from "../data/altinnStudioApps.mjs";
import packageSources from "../data/packageSources.mjs";

// Utils
import { BodyTooLargeError, readBoundedBytes, readBoundedJson, readBoundedText } from "../utils/boundedBody.mjs";
import { compileXmlSchema, convertXmlToJson } from "../utils/xmlToJsonConverter.mjs";
import { exampleDataDir, readExampleFilesFromDisk } from "../utils/exampleFiles.mjs";
import { extractNugetPackageVersion, latestStableVersion } from "../utils/nugetPackageVersion.mjs";
import { fetchTestmotorApps, fetchTestmotorFormXml, fetchTestmotorSubformXml, testmotorAppId } from "../utils/testmotorClient.mjs";
import { isTransientError, isTransientStatus, noteTransientFailure } from "../utils/cache.mjs";
import { createConcurrencyLimiter } from "../utils/concurrencyLimiter.mjs";
import { extractAltinnAppFrontendVersions } from "../utils/altinnAppFrontendVersions.mjs";
import { extractFields } from "../utils/xsdValueTypes.mjs";
import { log } from "../utils/logger.mjs";
import { requestTimeoutMs } from "../utils/settings.mjs";
import { stripJsonComments } from "../utils/stripJsonComments.mjs";

const resourceValueLanguages = ["nb", "nn"];

// Every endpoint fans out over all tracked apps at once, and the dashboard calls several endpoints together, so
// without a cap one "Synchronize" opens well over a hundred connections to Altinn Studio at the same time (measured:
// ~180 requests, peaking at ~160 concurrent). All requests share this one gate, whatever mix of endpoints is in
// flight. The default trades a little wall-clock for being a reasonable client; raise ALTINN_STUDIO_CONCURRENCY for a
// faster cold sync, lower it if Altinn Studio starts refusing connections.
const parsedConcurrency = Number.parseInt(process.env.ALTINN_STUDIO_CONCURRENCY, 10);
const altinnStudioConcurrency = Number.isInteger(parsedConcurrency) && parsedConcurrency > 0 ? parsedConcurrency : 16;
const limitAltinnStudioRequest = createConcurrencyLimiter(altinnStudioConcurrency);

// Example data is assembled per app, and an app's work is nearly all waiting: one request to the testmotor, one
// schema fetch per data type. Running the apps together turns those round trips into a few waves rather than one
// long queue.
//
// Bounded rather than unbounded because one testmotor answer carries every example file for an app (the largest
// runs to several megabytes), and there is nothing to gain from holding every app's at once.
// Altinn Studio requests stay inside their own budget above whatever this is set to.
const EXAMPLE_DATA_APP_CONCURRENCY = 8;
const limitExampleDataApp = createConcurrencyLimiter(EXAMPLE_DATA_APP_CONCURRENCY);

/**
 * Asks a registry for a package's latest version, and answers null when it cannot be had.
 *
 * Every failure answers null, and a failure that may not happen again (a timeout, a 5xx, a 429) is noted first, so the
 * endpoint does not cache an answer that is missing a version only because a registry had a bad moment.
 *
 * @param {string} url - Where to ask.
 * @param {(data: any) => string|null|undefined} pickVersion - Reads the version out of the parsed answer. It runs
 *   inside the same guard, so an answer of an unexpected shape also answers null.
 * @param {Object} [headers] - Extra request headers.
 * @returns {Promise<string|null>} The version, or null.
 */
async function fetchLatestVersion(url, pickVersion, headers) {
    try {
        const response = await fetch(url, { headers, signal: AbortSignal.timeout(requestTimeoutMs()) });
        if (!response.ok) {
            if (isTransientStatus(response.status)) noteTransientFailure();
            return null;
        }
        return pickVersion(await readBoundedJson(response)) ?? null;
    } catch (error) {
        if (isTransientError(error)) noteTransientFailure();
        return null;
    }
}

/**
 * Fetches the latest version of a package from the npm registry.
 *
 * @param {string} packageName - The name of the npm package to fetch the latest version for.
 * @returns {Promise<string|null>} The latest version of the package, or null if it cannot be fetched.
 */
async function fetchLatestVersionFromNpm(packageName) {
    // Encode every "/" so scoped names like "@scope/name" become "@scope%2Fname" for the registry path.
    const encodedName = packageName.replaceAll("/", "%2F");
    return fetchLatestVersion(`https://registry.npmjs.org/${encodedName}/latest`, (data) => data.version);
}

/**
 * Fetches the latest version of a package from a GitHub repository.
 *
 * @param {string} repo - The GitHub repository in the format "owner/repo".
 * @returns {Promise<string|null>} The latest version of the package, or null if it cannot be fetched.
 */
async function fetchLatestVersionFromGithub(repo) {
    // GitHub's REST API rejects requests without a User-Agent header (HTTP 403), so one must be sent explicitly.
    return fetchLatestVersion(`https://api.github.com/repos/${repo}/releases/latest`, (data) => data.tag_name?.replace(/^v/, ""), {
        "User-Agent": "altinn-studio-custom-components-api",
        Accept: "application/vnd.github+json"
    });
}

/**
 * Fetches the latest stable version of a package from a NuGet v3 feed.
 *
 * Reads the feed's version list for the package (its PackageBaseAddress `index.json`), which lists every version in
 * the order it was published, and picks the highest stable one.
 *
 * @param {string} feed - The feed's package base address, ending in a slash.
 * @param {string} packageName - The NuGet package id.
 * @returns {Promise<string|null>} The latest stable version of the package, or null if it cannot be fetched.
 */
async function fetchLatestVersionFromNuget(feed, packageName) {
    // The base address takes the id in lower case, as the NuGet v3 protocol requires.
    const id = encodeURIComponent(packageName.toLowerCase());
    return fetchLatestVersion(`${feed}${id}/index.json`, (data) => latestStableVersion(data.versions));
}

/**
 * Fetches the latest versions of all packages defined in the packageSources object.
 *
 * @returns {Promise<Object>} An object containing the latest versions of all packages.
 */
export async function getLatestPackageVersions() {
    const versionPromises = Object.entries(packageSources).map(async ([key, source]) => {
        const origin = source.package ?? source.repo ?? source.type;
        let version = null;
        if (source.type === "npm") {
            version = await fetchLatestVersionFromNpm(source.package);
        } else if (source.type === "github") {
            version = await fetchLatestVersionFromGithub(source.repo);
        } else if (source.type === "nuget") {
            version = await fetchLatestVersionFromNuget(source.feed, source.package);
        }
        // The fetch helpers swallow their errors and answer null, so this is the only place the outcome is visible.
        if (version) {
            log.ok({ scope: key, category: "Latest version", message: `${version} (${origin})` });
        } else {
            log.warn({ scope: key, category: "Latest version not resolved", message: `${source.type}: ${origin}` });
        }
        return { [key]: version };
    });

    return Promise.all(versionPromises).then((versions) => Object.assign({}, ...versions));
}

/**
 * Fetches the content of a file from a Gitea repository using the Altinn Studio API.
 *
 * @async
 * @function
 * @param {string} appOwner - The owner of the application repository.
 * @param {string} appName - The name of the application repository.
 * @param {string} filePath - The path to the file within the repository.
 * @param {Object} [options]
 * @param {boolean} [options.optional=false] - Set when a missing file is either expected (not every app ships a
 *   nynorsk resource file) or already reported by the caller with better context. A 404 is then recorded as progress
 *   instead of a warning, so the report only warns about files that are actually supposed to be there.
 * @param {boolean} [options.asStored=false] - Set to get the file exactly as it is stored. A `.json` file is otherwise
 *   made ready to parse: its comments and a byte order mark are left out.
 * @returns {Promise<string|null>} The content of the requested file, or null when it is not there (a 404).
 * @throws {Error} If the fetch operation fails or the response is not OK.
 */
async function fetchGiteaFileContent(appOwner, appName, filePath, options) {
    const url = `https://altinn.studio/repos/${appOwner}/${appName}/raw/branch/${giteaBranch()}/${filePath}`;
    return fetchGiteaUrl(url, appOwner, appName, filePath, options);
}

/**
 * The branch every Altinn Studio file is read from. "master" is Gitea's historical default; set GITEA_BRANCH for apps
 * that use "main".
 *
 * @returns {string}
 */
function giteaBranch() {
    return process.env.GITEA_BRANCH || "master";
}

/**
 * Lists a folder in an Altinn Studio app repository through Gitea's contents API, which, unlike the raw file URLs,
 * can tell what a folder holds.
 *
 * @async
 * @param {string} appOwner - The owner of the application repository.
 * @param {string} appName - The name of the application repository.
 * @param {string} folderPath - The path to the folder within the repository.
 * @param {Object} [options] - As for fetchGiteaFileContent.
 * @returns {Promise<Array<{name: string, path: string, type: string}>|null>} The folder's entries, or null when the
 *   folder is not there (a 404).
 * @throws {Error} If the fetch fails or the answer is not a folder listing.
 */
async function fetchGiteaFolder(appOwner, appName, folderPath, options) {
    const encodedPath = folderPath.split("/").map(encodeURIComponent).join("/");
    const url = `https://altinn.studio/repos/api/v1/repos/${appOwner}/${appName}/contents/${encodedPath}?ref=${encodeURIComponent(giteaBranch())}`;
    const content = await fetchGiteaUrl(url, appOwner, appName, folderPath, options);
    if (content === null) {
        return null;
    }
    const entries = JSON.parse(content);
    // The contents API answers a single object for a file, so anything but a list means the path is not a folder.
    if (!Array.isArray(entries)) {
        throw new Error(`${folderPath} is not a folder`);
    }
    return entries;
}

/**
 * Fetches a URL from Altinn Studio with the Gitea token, inside the shared request budget.
 *
 * @async
 * @param {string} url - The URL to fetch.
 * @param {string} appOwner - The owner of the application repository, for the report.
 * @param {string} appName - The name of the application repository, for the report.
 * @param {string} filePath - The repository path the URL is for, for the report.
 * @param {Object} [options] - As for fetchGiteaFileContent.
 * @returns {Promise<string|null>} The answer, or null for a 404.
 * @throws {Error} If the fetch operation fails or the response is not OK.
 */
async function fetchGiteaUrl(url, appOwner, appName, filePath, { optional = false, asStored = false } = {}) {
    const token = process.env.GITEA_TOKEN;
    // Fail fast with a clear message when the token is missing. Without it Altinn Studio returns an HTML login page,
    // which otherwise surfaces later as a confusing "Premature end of data in tag div" XML parse error.
    if (!token || !token.trim()) {
        throw new Error("GITEA_TOKEN is not set. Add it to your .env (see .env.sample) to fetch Altinn Studio data.");
    }
    const timeoutMs = requestTimeoutMs();
    try {
        // The slot is held until the body has been read, so the cap bounds open connections rather than just how many
        // requests have been started.
        return await limitAltinnStudioRequest(async () => {
            // The clock starts once the request has a slot, so time spent waiting behind other requests does not count
            // against it: on a slow day the tail of a sync would otherwise time out without ever having been sent.
            const response = await fetch(url, {
                method: "GET",
                headers: {
                    Authorization: `Bearer ${token}`
                },
                signal: AbortSignal.timeout(timeoutMs)
            });
            if (!response.ok) {
                // Missing files are expected (optional layouts/subforms); return null so callers can skip them gracefully.
                if (response.status === 404) {
                    if (optional) {
                        log.progress(`⚠️ Optional file not found: ${appOwner}/${appName} ${filePath}`);
                    } else {
                        log.warn({ scope: `${appOwner}/${appName}`, category: "File not found in Altinn Studio", message: filePath });
                    }
                    return null;
                }
                // No severity marker in the message: it is reported as the detail of whichever event the caller records.
                // The status stays in it because the catch below reads a 5xx or a 429 from it as a transient failure.
                throw new Error(`Failed to fetch ${filePath} (status ${response.status}) from ${url}`);
            }
            if (asStored) {
                // Decoded from the bytes, since a text decoder leaves out a byte order mark.
                return (await readBoundedBytes(response)).toString("utf8");
            }
            let content = await readBoundedText(response);

            // If it's a JSON file, strip comments to prevent JSON.parse() failures
            if (filePath.toLowerCase().endsWith(".json")) {
                content = stripJsonComments(content);
            }

            return content;
        });
    } catch (error) {
        // The caller records this failure with its own context (which app, which endpoint), so logging it here too
        // would only duplicate a line in the report. Keep the exact URL for verbose runs.
        log.progress(`⚠️ Error fetching file content from ${url}: ${error.message}`);
        if (isTransientError(error)) noteTransientFailure();
        // The abort says only "The operation was aborted due to timeout", and the caller reports the message without the url.
        if (error?.name === "TimeoutError") {
            throw new Error(`${filePath} was not answered within ${timeoutMs} ms by ${url}`, { cause: error });
        }
        if (error instanceof BodyTooLargeError) {
            throw new Error(`${filePath} from ${url}: ${error.message}`, { cause: error });
        }
        throw error;
    }
}

/**
 * Fetches a JSON file from an Altinn Studio app repository and parses it.
 *
 * @async
 * @param {string} appOwner - The owner of the application repository.
 * @param {string} appName - The name of the application repository.
 * @param {string} filePath - The path to the file within the repository.
 * @param {Object} [options] - As for fetchGiteaFileContent.
 * @returns {Promise<Object|null>} The parsed JSON, or null when the file is not there (a 404).
 * @throws {Error} If the fetch fails or the content is not valid JSON.
 */
async function fetchGiteaJson(appOwner, appName, filePath, options) {
    const fileContent = await fetchGiteaFileContent(appOwner, appName, filePath, options);
    return fileContent ? JSON.parse(fileContent) : null;
}

/**
 * Fetches the display layout JSON from an Altinn Studio app repository.
 *
 * @async
 * @function
 * @param {string} appOwner - The owner of the application repository.
 * @param {string} appName - The name of the application repository.
 * @param {string} filePath - The repository path of the display layout file to fetch.
 * @returns {Promise<Object|null>} The parsed JSON content of the display layout, or null if the file is missing.
 * @throws {Error} If fetching or parsing the display layout fails.
 */
async function fetchDisplayLayoutFromAltinnStudio(appOwner, appName, filePath) {
    return fetchGiteaJson(appOwner, appName, filePath);
}

/**
 * Fetches the display layout JSON for a subform from an Altinn Studio app repository.
 *
 * @async
 * @function
 * @param {string} appOwner - The owner of the application repository.
 * @param {string} appName - The name of the application repository.
 * @param {string} subFormDataType - The data type of the subform for which to fetch the display layout.
 * @returns {Promise<Object>} The parsed JSON content of the subform display layout.
 * @throws {Error} If fetching or parsing the subform display layout fails.
 */
async function fetchSubFormDisplayLayoutFromAltinnStudio(appOwner, appName, subFormDataType) {
    const filePath = `App/ui/subform-${subFormDataType}/layouts/${subFormDataType}.json`;
    // getSubFormLayout reports a missing layout as an error naming the subform, so a 404 warning here would only
    // report the same thing twice.
    return fetchGiteaJson(appOwner, appName, filePath, { optional: true });
}

/**
 * Helper function to fetch and validate a subform layout.
 * @param {string} appOwner
 * @param {string} appName
 * @param {string} subFormDataType
 * @returns {Promise<Object|null>}
 */
async function getSubFormLayout(appOwner, appName, subFormDataType) {
    try {
        const subLayout = await fetchSubFormDisplayLayoutFromAltinnStudio(appOwner, appName, subFormDataType);
        if (!subLayout) {
            throw new Error(`No layout file found for subform ${subFormDataType}`);
        }
        log.ok({ scope: `${appOwner}/${appName}`, category: "Subform layout" });
        return subLayout;
    } catch (error) {
        log.error({
            scope: `${appOwner}/${appName}`,
            category: "Subform layout not fetched",
            message: subFormDataType,
            detail: error.message
        });
        return null;
    }
}

/**
 * Whether a page has at least one custom component, which is what makes it a display layout: the pages the custom
 * components render, as opposed to the form pages made of Altinn's own components.
 *
 * @param {Object} layout - The parsed page.
 * @returns {boolean}
 */
export function hasCustomComponent(layout) {
    const components = layout?.data?.layout;
    return Array.isArray(components) && components.some((component) => component?.type === "Custom" && component?.tagName?.length > 0);
}

/**
 * The layout sets whose pages count as the app's own: every set in App/ui/layout-sets.json except the sets of the
 * subforms the catalogue lists, which are fetched as subforms. An app with no layout-sets.json has one set, in App/ui.
 *
 * @async
 * @param {string} appOwner - The owner of the application repository.
 * @param {string} appName - The name of the application repository.
 * @param {Array<{dataType: string}>} [subForms] - The app's subforms in the catalogue.
 * @returns {Promise<Array<{id: string|null, folder: string}>>} Each set's id and the folder its pages are in.
 * @throws {Error} If layout-sets.json cannot be fetched or read.
 */
async function getLayoutSets(appOwner, appName, subForms) {
    const layoutSets = await fetchGiteaJson(appOwner, appName, "App/ui/layout-sets.json", { optional: true });
    if (!layoutSets) {
        return [{ id: null, folder: "App/ui/layouts" }];
    }
    const subformSetIds = new Set((subForms ?? []).map((subForm) => `subform-${subForm.dataType}`));
    return (Array.isArray(layoutSets.sets) ? layoutSets.sets : [])
        .filter((set) => typeof set?.id === "string" && set.id.length > 0 && !subformSetIds.has(set.id))
        .map((set) => ({ id: set.id, folder: `App/ui/${set.id}/layouts` }));
}

/**
 * Fetches every page in one layout set, the way app-lib reads them: every .json file in the set's layouts folder.
 *
 * A page that cannot be fetched or parsed is left out and reported, and so is a set whose folder cannot be listed.
 *
 * @async
 * @param {string} appOwner - The owner of the application repository.
 * @param {string} appName - The name of the application repository.
 * @param {{id: string|null, folder: string}} layoutSet - The set, from getLayoutSets.
 * @returns {Promise<Array<{name: string, path: string, layoutSet: string|null, layout: Object}>>} The set's pages, in file name order.
 */
async function getLayoutSetPages(appOwner, appName, layoutSet) {
    const scope = `${appOwner}/${appName}`;
    let entries;
    try {
        entries = await fetchGiteaFolder(appOwner, appName, layoutSet.folder, { optional: true });
    } catch (error) {
        log.error({ scope, category: "Layout set not listed", message: layoutSet.folder, detail: error.message });
        return [];
    }
    const pageFiles = (entries ?? [])
        .filter((entry) => entry?.type === "file" && typeof entry.name === "string" && entry.name.toLowerCase().endsWith(".json"))
        .sort((a, b) => a.name.localeCompare(b.name));
    const pages = await Promise.all(
        // One page that cannot be read costs that page, not the app's other pages.
        pageFiles.map(async (entry) => {
            const name = entry.name.slice(0, -".json".length);
            const path = `${layoutSet.folder}/${entry.name}`;
            try {
                const layout = await fetchDisplayLayoutFromAltinnStudio(appOwner, appName, path);
                return layout ? { name, path, layoutSet: layoutSet.id, layout } : null;
            } catch (error) {
                log.error({ scope, category: "Layout not fetched", message: path, detail: error.message });
                return null;
            }
        })
    );
    return pages.filter((page) => page !== null);
}

/**
 * Fetches an app's static option lists: every .json file in App/options, each a list of options whose label,
 * description and help text can be text resource ids. An app with no App/options folder has none.
 *
 * A list that cannot be fetched, parsed, or is not a list is left out and reported, and so is the folder when it
 * cannot be listed.
 *
 * @async
 * @param {string} appOwner - The owner of the application repository.
 * @param {string} appName - The name of the application repository.
 * @returns {Promise<Array<{id: string, path: string, options: Array<Object>}>>} The lists, in file name order. The id
 *   is the file name without .json, which is what a component's optionsId names.
 */
async function getOptionLists(appOwner, appName) {
    const scope = `${appOwner}/${appName}`;
    let entries;
    try {
        entries = await fetchGiteaFolder(appOwner, appName, "App/options", { optional: true });
    } catch (error) {
        log.error({ scope, category: "Option lists not listed", detail: error.message });
        return [];
    }
    const listFiles = (entries ?? [])
        .filter((entry) => entry?.type === "file" && typeof entry.name === "string" && entry.name.toLowerCase().endsWith(".json"))
        .sort((a, b) => a.name.localeCompare(b.name));
    const lists = await Promise.all(
        listFiles.map(async (entry) => {
            const path = `App/options/${entry.name}`;
            try {
                const options = await fetchGiteaJson(appOwner, appName, path);
                if (!options) {
                    return null;
                }
                if (!Array.isArray(options)) {
                    throw new Error("not a list of options");
                }
                return { id: entry.name.slice(0, -".json".length), path, options };
            } catch (error) {
                log.error({ scope, category: "Option list not fetched", message: path, detail: error.message });
                return null;
            }
        })
    );
    return lists.filter((list) => list !== null);
}

/**
 * Fetches the items of an app's footer, App/ui/footer.json, whose titles and targets can be text resource ids.
 *
 * @async
 * @param {string} appOwner - The owner of the application repository.
 * @param {string} appName - The name of the application repository.
 * @returns {Promise<Array<Object>|null>} The footer's items, or null when the app has no footer or it cannot be read,
 *   which is reported.
 */
async function getFooter(appOwner, appName) {
    try {
        const footer = await fetchGiteaJson(appOwner, appName, "App/ui/footer.json", { optional: true });
        if (!footer) {
            return null;
        }
        if (!Array.isArray(footer.footer)) {
            throw new Error("has no footer list");
        }
        return footer.footer;
    } catch (error) {
        log.error({ scope: `${appOwner}/${appName}`, category: "Footer not fetched", detail: error.message });
        return null;
    }
}

/**
 * Reads the text resource keys an app's process names, from the filenameTextResourceKey elements in
 * App/config/process/process.bpmn, which give the file names of the PDFs the process makes.
 *
 * @async
 * @param {string} appOwner - The owner of the application repository.
 * @param {string} appName - The name of the application repository.
 * @returns {Promise<string[]|null>} Each key once, in the order the process names them, or null when the app has no
 *   process.bpmn or it cannot be fetched, which is reported.
 */
async function getProcessTextResourceKeys(appOwner, appName) {
    try {
        const bpmn = await fetchGiteaFileContent(appOwner, appName, "App/config/process/process.bpmn", { optional: true });
        if (!bpmn) {
            return null;
        }
        const keys = [...bpmn.matchAll(/<(?:[\w.-]+:)?filenameTextResourceKey>\s*([^<]*?)\s*<\//g)].map((match) => match[1]).filter(Boolean);
        return [...new Set(keys)];
    } catch (error) {
        log.error({ scope: `${appOwner}/${appName}`, category: "Process not fetched", detail: error.message });
        return null;
    }
}

/**
 * Fetches the layouts for all Altinn Studio apps and their associated subforms, and returns them as an array of layout objects.
 *
 * Each app's pages are found in the app itself rather than listed by hand: every .json file in the layouts folder of
 * each set in its layout-sets.json. A page with a custom component goes in `displayLayouts`, every other page in
 * `formLayouts`. If the app has associated subforms, their layouts are fetched too. The resulting array holds one
 * object per app, with the app owner, app name, data type, its display layouts, its form layouts, and the subforms it
 * carries, each with the layout fetched from that app's repository. A subform is not an entry of its own: it is only
 * ever seen through an app. Each app also carries the other files that bind text resources: its option lists in
 * `optionLists`, its footer's items in `footer`, and the text resource keys its process.bpmn names in
 * `processTextResourceKeys`.
 *
 * A page that cannot be fetched or parsed is left out and reported. An app none of whose pages could be read is left out
 * as well, so the array can be shorter than the catalogue.
 *
 * @async
 * @function
 * @returns {Promise<Array<Object>>} A promise that resolves to an array of layout objects, one per Altinn Studio app that has a page.
 */
export async function getDisplayLayouts() {
    const layoutPromises = altinnStudioApps.map(({ appOwner, appName, dataType, subForms }) => {
        return getLayoutSets(appOwner, appName, subForms)
            .then((layoutSets) => Promise.all(layoutSets.map((layoutSet) => getLayoutSetPages(appOwner, appName, layoutSet))))
            .then(async (pagesPerSet) => {
                const pages = pagesPerSet.flat();
                if (!pages.length) {
                    throw new Error(`No layout found for ${appOwner}/${appName}`);
                }
                const displayLayouts = pages.filter((page) => hasCustomComponent(page.layout));
                const formLayouts = pages.filter((page) => !hasCustomComponent(page.layout));
                log.ok({
                    scope: `${appOwner}/${appName}`,
                    category: "Layouts",
                    message: `${displayLayouts.length} display, ${formLayouts.length} form`
                });
                if (subForms) {
                    subForms = await Promise.all(
                        subForms.map(async (subForm) => {
                            const subFormDataType = subForm.dataType;
                            const subFormLayout = await getSubFormLayout(appOwner, appName, subFormDataType);
                            return {
                                ...subForm,
                                layout: subFormLayout
                            };
                        })
                    );
                }
                const [optionLists, footer, processTextResourceKeys] = await Promise.all([
                    getOptionLists(appOwner, appName),
                    getFooter(appOwner, appName),
                    getProcessTextResourceKeys(appOwner, appName)
                ]);
                return {
                    appOwner,
                    appName,
                    dataType,
                    displayLayouts,
                    formLayouts,
                    optionLists,
                    footer,
                    processTextResourceKeys,
                    subForms
                };
            })
            .catch((error) => {
                log.error({ scope: `${appOwner}/${appName}`, category: "Display layouts not fetched", detail: error.message });
                return null;
            });
    });
    const layouts = await Promise.all(layoutPromises);
    return layouts.filter((layout) => layout !== null);
}

/**
 * Fetches the package-lock.json file from an Altinn Studio app repository and extracts the version information.
 *
 * @async
 * @function
 * @param {string} appOwner - The owner of the application repository.
 * @param {string} appName - The name of the application repository.
 * @returns {Promise<Object>} An object containing the version information from the package-lock.json file.
 * @throws {Error} If fetching or parsing the package-lock.json file fails.
 */
async function fetchPackageLockFromAltinnStudio(appOwner, appName) {
    const filePath = "App/package-lock.json";
    // getPackageVersions reports the app as unresolved, which covers a missing lockfile as well as one that
    // doesn't list the components package.
    return fetchGiteaJson(appOwner, appName, filePath, { optional: true });
}

/**
 * Fetches the resource file for a given app and language from Gitea.
 *
 * @async
 * @param {string} appOwner - The owner of the app repository.
 * @param {string} appName - The name of the app repository.
 * @param {string} [language="nb"] - The language code for the resource file (default is "nb").
 * @returns {Promise<Object|null>} The parsed JSON content of the resource file, or null when the app has none in that language.
 */
async function fetchAppResourceFile(appOwner, appName, language = "nb") {
    const filePath = `App/config/texts/resource.${language}.json`;
    // Apps are not required to ship every language (most have no nynorsk file), so a missing one is normal and not
    // worth a warning. getAppResourceValues still warns about an app with no readable resource file at all.
    return fetchGiteaJson(appOwner, appName, filePath, { optional: true });
}

/**
 * One tracked app's own resource file in one language, as the text it is stored as.
 *
 * For the statistics' copy of the file with the entries that repeat the package's text taken out: removing them from
 * the stored text, rather than writing the parsed file back out, keeps the app's own formatting, so the change in the
 * app repository is only the removed lines. Only the apps in the catalogue (and their subforms) and the supported
 * languages are answered, so this cannot be used to read any other file from Altinn Studio.
 *
 * @async
 * @param {string} appOwner - The owner of the app repository.
 * @param {string} appName - The name of the app repository.
 * @param {string} language - The language of the file.
 * @returns {Promise<string|null>} The file's text, or null when the app is not tracked, the language is not supported,
 *   or the app has no such file.
 * @throws {Error} If Altinn Studio cannot be reached or answers with an error other than a 404.
 */
export async function getAppResourceFileText(appOwner, appName, language) {
    // The request only picks an entry. The URL is built from the catalogue and the language list, so the token can only
    // ever fetch a tracked app's resource file, whatever the request holds.
    const trackedLanguage = resourceValueLanguages.find((entry) => entry === language);
    const trackedApp = altinnStudioApps.find((app) => app.appOwner === appOwner && app.appName === appName);
    if (!trackedLanguage || !trackedApp) {
        return null;
    }
    return fetchGiteaFileContent(trackedApp.appOwner, trackedApp.appName, `App/config/texts/resource.${trackedLanguage}.json`, {
        optional: true,
        asStored: true
    });
}

/**
 * Merges multiple resource files into a single array of resource objects,
 * grouping values by their resource ID and language.
 *
 * @param {...Object} files - The resource files to merge. Each file should have a `language` property (string)
 *   and a `resources` property (array of objects with `id` and `value`).
 * @returns {Array<Object>} An array of merged resource objects, each with an `id` and a `values` object
 *   mapping language codes to their respective values.
 */
function mergeResourceFiles(...files) {
    // A Map, because the ids come from the app's own files: on a plain object an id such as "constructor" or
    // "__proto__" finds a property every object already has, and the merge either throws or writes onto it.
    const resultMap = new Map();

    files.forEach((file) => {
        const { language, resources } = file;

        resources.forEach(({ id, value }) => {
            if (!resultMap.has(id)) {
                resultMap.set(id, { id, values: {} });
            }

            resultMap.get(id).values[language] = value;
        });
    });

    return [...resultMap.values()];
}

/**
 * The supported language a request asked for, or null for "every supported language".
 *
 * Exported so the endpoint can reduce what arrives in the query string to one of three answers *before* it reaches
 * the cache. The cached getter is keyed on its arguments, so an un-narrowed value would give `?language=xx` and
 * `?language=yy` a cache entry each, despite both meaning the same thing and doing the same work: a full fan-out
 * to Altinn Studio per distinct spelling, and an entry per spelling in a map that only evicts on failure.
 *
 * Anything that is not one of the supported languages means "all of them", which is what an absent parameter means.
 * That covers the array or object a query string can also yield (`?language[]=nb`): the comparison is by identity,
 * so neither is ever equal to a language and both fall through to null.
 *
 * @param {unknown} value - Whatever the caller asked for.
 * @returns {string|null} The language to fetch, or null to fetch all of them.
 */
export function supportedResourceLanguage(value) {
    return resourceValueLanguages.includes(value) ? value : null;
}

/**
 * Fetches resource values for all Altinn Studio apps for a given language.
 *
 * Iterates over the list of Altinn Studio apps, fetches the resource file for each app in the specified language,
 * and returns an array of objects containing the app owner, app name, and the fetched resource values.
 * If fetching fails for an app, it logs the error and excludes that app from the result.
 *
 * @async
 * @param {string} [language] - Optional language code to restrict the fetch to (e.g. 'nb', 'nn'). When omitted or
 *   not one of the supported languages, resource values for all supported languages are returned.
 * @returns {Promise<Array<{ appOwner: string, appName: string, resourceValues: any }>>}
 *   A promise that resolves to an array of resource value objects for each app.
 */
export async function getAppResourceValues(language) {
    const requested = supportedResourceLanguage(language);
    const languages = requested ? [requested] : resourceValueLanguages;
    const appResourcePromises = altinnStudioApps.map(async ({ appOwner, appName }) => {
        try {
            const resourceFiles = await Promise.all(
                languages.map((lang) =>
                    fetchAppResourceFile(appOwner, appName, lang)
                        .then((file) => {
                            // A missing file resolves to null, and an app can ship a resource file without a
                            // "resources" array. Skip either case: passing one on would throw inside
                            // mergeResourceFiles and take down every language for this app, not just this one.
                            if (!Array.isArray(file?.resources)) {
                                return null;
                            }
                            log.ok({ scope: `${appOwner}/${appName}`, category: "App resources", message: lang });
                            return { language: lang, resources: file.resources };
                        })
                        .catch((error) => {
                            log.warn({
                                scope: `${appOwner}/${appName}`,
                                category: "App resources unreadable",
                                message: `resource.${lang}.json`,
                                detail: error.message
                            });
                            return null;
                        })
                )
            );

            const validResourceFiles = resourceFiles.filter((file) => file !== null);

            if (validResourceFiles.length === 0) {
                log.warn({
                    scope: `${appOwner}/${appName}`,
                    category: "App skipped — no readable resource file",
                    message: languages.map((lang) => `resource.${lang}.json`).join(", ")
                });
                return null;
            }

            const resourceValues = mergeResourceFiles(...validResourceFiles);

            return {
                appOwner,
                appName,
                resourceValues
            };
        } catch (error) {
            log.error({ scope: `${appOwner}/${appName}`, category: "App resources not fetched", detail: error.message });
            return null;
        }
    });

    const resources = await Promise.all(appResourcePromises);
    return resources.filter((resource) => resource !== null);
}

/**
 * Fetches the Index.cshtml file from an Altinn Studio app repository, which typically contains references to frontend assets.
 * This function is used to extract the versions of the altinn-app-frontend CSS and JS files referenced in the Index.cshtml.
 * @param {string} appOwner - The owner of the application repository.
 * @param {string} appName - The name of the application repository.
 * @returns {Promise<string|null>} The content of the Index.cshtml file, or null when the app has none.
 * @throws {Error} If fetching the Index.cshtml file fails.
 */
async function fetchAltinnAppIndexHtml(appOwner, appName) {
    const filePath = "App/views/Home/Index.cshtml";
    const fileContent = await fetchGiteaFileContent(appOwner, appName, filePath);
    return fileContent;
}

/**
 * Fetches an app's App.csproj and reads the version of the Dibk.Ftpb.Common.AltinnApps NuGet package it references.
 *
 * Unlike the other package versions, a failure here does not drop the app from the report: the version is shown as
 * missing and the failure is logged, since the other columns for the app are still worth seeing.
 *
 * @async
 * @param {string} appOwner - The owner of the application repository.
 * @param {string} appName - The name of the application repository.
 * @returns {Promise<string|null>} The referenced version, or null when the file or the reference is missing.
 */
async function fetchDibkFtpbCommonAltinnAppsVersion(appOwner, appName) {
    try {
        const csproj = await fetchGiteaFileContent(appOwner, appName, "App/App.csproj");
        return extractNugetPackageVersion(csproj, "Dibk.Ftpb.Common.AltinnApps");
    } catch (error) {
        log.warn({ scope: `${appOwner}/${appName}`, category: "Dibk.Ftpb.Common.AltinnApps version not resolved", message: error.message });
        return null;
    }
}

/**
 * Extracts the version of the altinn-studio-custom-components package from the given package-lock.json content.
 * @param {Object} packageLock - The parsed JSON content of the package-lock.json file.
 * @returns {string} The version of the altinn-studio-custom-components package.
 * @throws {Error} If the package-lock.json is missing, or does not list the altinn-studio-custom-components package.
 */
function extractAltinnStudioCustomComponentsVersion(packageLock) {
    // Distinguishes "no lockfile in the repo" from "lockfile without the package". The lockfile is fetched as optional,
    // so this message is the only explanation the report gets.
    if (!packageLock) {
        throw new Error("App/package-lock.json not found in the repository");
    }
    const dependencies = packageLock?.packages || {};
    const altinnStudioCustomComponents = dependencies?.["node_modules/@arkitektum/altinn-studio-custom-components"];
    if (altinnStudioCustomComponents?.version) {
        return altinnStudioCustomComponents.version;
    }
    throw new Error("altinn-studio-custom-components not found in package-lock.json");
}

/**
 * Fetches and returns the versions of the altinn-studio-custom-components package, the altinn-app-frontend assets and the Dibk.Ftpb.Common.AltinnApps NuGet package for all Altinn Studio apps.
 *
 * Iterates over the list of Altinn Studio applications, fetches their package-lock.json, Index.cshtml and App.csproj files to extract version information,
 * and returns an array of objects containing the app owner, app name, and version details. If fetching version information fails for an app, it logs
 * the error and skips that app.
 *
 * @async
 * @function
 * @returns {Promise<Array<Object>>} A promise that resolves to an array of objects with version information for each app.
 */
export async function getPackageVersions() {
    const versionPromises = altinnStudioApps.map(async ({ appOwner, appName }) => {
        try {
            const [packageLock, indexHtml, dibkFtpbCommonAltinnAppsVersion] = await Promise.all([
                fetchPackageLockFromAltinnStudio(appOwner, appName),
                fetchAltinnAppIndexHtml(appOwner, appName),
                fetchDibkFtpbCommonAltinnAppsVersion(appOwner, appName)
            ]);
            const altinnStudioCustomComponentsVersion = extractAltinnStudioCustomComponentsVersion(packageLock);
            const altinnAppFrontendVersions = extractAltinnAppFrontendVersions(indexHtml);
            log.ok({ scope: `${appOwner}/${appName}`, category: "Package versions", message: altinnStudioCustomComponentsVersion });
            return {
                appOwner,
                appName,
                packageVersions: {
                    altinnStudioCustomComponents: altinnStudioCustomComponentsVersion,
                    altinnAppFrontendCSS: altinnAppFrontendVersions.css,
                    altinnAppFrontendJS: altinnAppFrontendVersions.js,
                    dibkFtpbCommonAltinnApps: dibkFtpbCommonAltinnAppsVersion
                }
            };
        } catch (error) {
            log.error({ scope: `${appOwner}/${appName}`, category: "Package versions not resolved", detail: error.message });
            return null;
        }
    });

    const versions = await Promise.all(versionPromises);
    return versions.filter((version) => version !== null);
}

/**
 * Retrieves the list of tracked Altinn Studio apps.
 *
 * Subforms are not listed as apps of their own. Each app names the subforms it carries in its `subForms`, which is the
 * only way the dashboard reaches a subform.
 *
 * @returns {Array<Object>} The tracked Altinn Studio apps.
 */
export function getAltinnStudioForms() {
    return altinnStudioApps;
}

/**
 * The repository path of the XSD for a data type. Shared so the callers that report a missing schema name the same
 * path that was fetched.
 *
 * @param {string} dataType - The data type to build the schema path for.
 * @returns {string} The path to the schema file within the repository.
 */
function xmlSchemaFilePath(dataType) {
    return `App/models/${dataType}.xsd`;
}

/**
 * Fetches the XML schema (XSD) file content for a given data type from an Altinn Studio app repository.
 *
 * @async
 * @param {string} appOwner - The owner of the Altinn Studio app.
 * @param {string} appName - The name of the Altinn Studio app.
 * @param {string} dataType - The data type whose XML schema should be fetched.
 * @returns {Promise<string|null>} The content of the XML schema file, or null when the app has none for that data type.
 */
async function fetchXmlSchemaFromAltinnStudio(appOwner, appName, dataType) {
    // Reported once by the caller, which then skips the affected example files rather than failing each of them with
    // an opaque parser error about a schema that was never there.
    return fetchGiteaFileContent(appOwner, appName, xmlSchemaFilePath(dataType), { optional: true });
}

/**
 * Fetches the application metadata JSON from an Altinn Studio app repository.
 *
 * @async
 * @function
 * @param {string} appOwner - The owner of the application repository.
 * @param {string} appName - The name of the application repository.
 * @returns {Promise<Object>} The parsed JSON content of the application metadata.
 * @throws {Error} If fetching or parsing the application metadata fails.
 */
async function fetchApplicationMetadataFromAltinnStudio(appOwner, appName) {
    const filePath = "App/config/applicationmetadata.json";
    return fetchGiteaJson(appOwner, appName, filePath);
}

/**
 * Fetches the application metadata for all Altinn Studio apps and returns it as an array of metadata objects.
 *
 * This function iterates over the list of Altinn Studio apps, fetches the application metadata for each app,
 * and returns an array of objects containing the app owner, app name, and the fetched metadata. If fetching
 * metadata fails for an app, it logs the error and excludes that app from the result.
 *
 * @async
 * @function
 * @returns {Promise<Array<Object>>} A promise that resolves to an array of application metadata objects for each app.
 */
export async function getApplicationMetadata() {
    const metadataPromises = altinnStudioApps.map(async ({ appOwner, appName }) => {
        try {
            const metadata = await fetchApplicationMetadataFromAltinnStudio(appOwner, appName);
            if (metadata) {
                log.ok({ scope: `${appOwner}/${appName}`, category: "Application metadata" });
            }
            return {
                appOwner,
                appName,
                metadata
            };
        } catch (error) {
            log.error({ scope: `${appOwner}/${appName}`, category: "Application metadata not fetched", detail: error.message });
            return null;
        }
    });

    const metadataArray = await Promise.all(metadataPromises);
    return metadataArray.filter((metadata) => metadata !== null);
}

/**
 * @typedef {Object} SubformDataModelCopy
 * @property {string} appOwner - The app holding this copy of the subform's model.
 * @property {string} appName - As above.
 * @property {string|null} error - Why `fields` is empty: the schema could not be read or parsed. The dashboard has to
 *   tell "this app holds no model" from "this app's model declares nothing".
 * @property {string|null} rootElement - The schema's root element.
 * @property {import("../utils/xsdValueTypes.mjs").XsdField[]} fields - As `extractFields` reads them.
 */

/**
 * @typedef {Object} SubformDataModels
 * @property {string} dataType - The subform's data type.
 * @property {SubformDataModelCopy[]} copies - One per app declaring the subform, in catalogue order.
 */

/**
 * Reads one app's copy of a subform's model. Nothing thrown escapes: a copy that cannot be read is answered with the
 * reason, so one app cannot cost the others theirs.
 *
 * @async
 * @param {string} appOwner
 * @param {string} appName
 * @param {string} dataType
 * @returns {Promise<SubformDataModelCopy>}
 */
async function subformDataModelCopy(appOwner, appName, dataType) {
    const scope = `${appOwner}/${appName}`;
    const filePath = xmlSchemaFilePath(dataType);
    const failed = (error) => {
        log.error({ scope, category: "Subform data model not read", message: filePath, detail: error });
        return { appOwner, appName, error, rootElement: null, fields: [] };
    };
    let xmlSchema;
    try {
        xmlSchema = await fetchXmlSchemaFromAltinnStudio(appOwner, appName, dataType);
    } catch (error) {
        return failed(`${filePath} could not be fetched from Altinn Studio (${error.message}).`);
    }
    if (!xmlSchema) {
        return failed(`${filePath} could not be read from Altinn Studio.`);
    }
    let parsed;
    try {
        parsed = extractFields(xmlSchema);
    } catch (error) {
        return failed(`${filePath} could not be parsed as a schema (${error.message}).`);
    }
    if (!parsed.rootElement) {
        return failed(`${filePath} declares no root element, so it could not be read as a schema.`);
    }
    log.ok({ scope, category: "Subform data model", message: dataType });
    return { appOwner, appName, error: null, ...parsed };
}

/**
 * Every app's copy of each subform's data model, so the dashboard can show where the copies have drifted apart.
 *
 * A subform's model is saved in each app that carries it, at `App/models/<dataType>.xsd` in that app's repository.
 * There is no master copy to read instead: the subform app names in the catalogue are not repositories of their own.
 *
 * @async
 * @returns {Promise<SubformDataModels[]>} One entry per subform data type, in the order the catalogue first declares
 *   each.
 */
export async function getSubformDataModels() {
    const declarers = new Map();
    for (const { appOwner, appName, subForms } of altinnStudioApps) {
        for (const { dataType } of subForms ?? []) {
            if (!declarers.has(dataType)) declarers.set(dataType, []);
            declarers.get(dataType).push({ appOwner, appName });
        }
    }
    return Promise.all(
        [...declarers].map(async ([dataType, apps]) => ({
            dataType,
            copies: await Promise.all(apps.map(({ appOwner, appName }) => subformDataModelCopy(appOwner, appName, dataType)))
        }))
    );
}

/**
 * @typedef {Object} ExampleFile
 * @property {string} name - What the file is offered as: its stem, with the ordering prefix and the file extension
 *   stripped, from both sources alike.
 * @property {"nb"|"nn"} lang - The language the example is written in. Nynorsk files are listed after the Bokmål ones of
 *   the same form, and only for apps the testmotor keeps them for. Subform examples and those on disk are Bokmål.
 * @property {Object} data - The file's XML converted to JSON, with the root element removed.
 */

/**
 * @typedef {Object} ExampleDataEntry
 * @property {string} appOwner - The app these examples belong to. A subform's examples belong to the app declaring it.
 * @property {string} appName - As above.
 * @property {string} dataType - The Altinn data type the examples are filed under.
 * @property {string|null} error - Why `files` is empty, when the reason is a failure rather than an absence. The
 *   dashboard has to tell "there are no examples for this" from "the examples could not be fetched".
 * @property {ExampleFile[]} files - In source order: the testmotor's own for main forms and subforms, prefix order on disk.
 */

/**
 * Converts one example file's XML to JSON.
 *
 * A failure is recorded and swallowed rather than thrown: one example that no longer validates against its schema
 * should cost that one file, not the rest of its app and not its subforms.
 *
 * @param {Object} params
 * @param {string} params.scope - The app the file belongs to, for the log.
 * @param {string} params.dataType - The data type the file belongs to.
 * @param {string} params.name - The file's label.
 * @param {string} params.contents - The XML.
 * @param {"nb"|"nn"} [params.lang="nb"] - The language the example is written in.
 * @param {import("../utils/xmlToJsonConverter.mjs").CompiledXmlSchema} params.schema - The schema to validate against.
 * @returns {ExampleFile|null} Null when the file could not be converted.
 */
function convertExampleFile({ scope, dataType, name, contents, lang = "nb", schema }) {
    try {
        log.progress(`📄 Processing XML: ${scope} - ${dataType} (${name})`);
        const data = convertXmlToJson(contents, schema);
        log.ok({ scope, category: "Example data", message: `${dataType} (${name})` });
        return { name, lang, data };
    } catch (error) {
        log.error({ scope, category: "Example file skipped", message: `${dataType} (${name})`, detail: error.message });
        return null;
    }
}

/**
 * One app's main form example files, unconverted, and why there are none when there are none.
 *
 * The testmotor is the source for every main form it holds, because it re-stamps the date fields on every request
 * and a file committed here cannot. Disk is consulted only for an app it does not hold.
 *
 * For an app the testmotor keeps Nynorsk examples for, those follow the Bokmål ones. Failing to read them costs only
 * them: the Bokmål files are still answered, and the failure is logged rather than put on the entry, whose `error` says
 * why it has no files at all.
 *
 * @async
 * @param {Object} app - The catalogue entry: `appOwner`, `appName` and `dataType`.
 * @param {Object} sources
 * @param {Array<{appId: string, supportsNynorsk?: boolean}>|null} sources.testmotorApps - The apps the testmotor
 *   holds, or null when the listing could not be read.
 * @param {string|null} sources.testmotorError - Why the listing could not be read, if it could not.
 * @returns {Promise<{files: Array<{name: string, contents: string, lang?: "nn"}>, error: string|null}>} A file
 *   without `lang` is Bokmål.
 */
async function readMainFormExampleFiles(app, { testmotorApps, testmotorError }) {
    const appId = testmotorAppId(app);
    const held = testmotorApps?.find((entry) => entry.appId === appId);
    if (held) {
        try {
            const [bokmaal, nynorsk] = await Promise.all([
                fetchTestmotorFormXml(appId),
                held.supportsNynorsk ? readNynorskExampleFiles(app, appId) : []
            ]);
            return { files: [...bokmaal, ...nynorsk], error: null };
        } catch (error) {
            log.error({
                scope: `${app.appOwner}/${app.appName}`,
                category: "Testmotor examples not fetched",
                message: app.dataType,
                detail: error.message
            });
            return { files: [], error: error.message };
        }
    }

    // An example folder is named after the data type rather than the app, so it can only be attributed to an app
    // when exactly one app claims that data type. varselplanoppstart-v3 and varselplanoppstart-v4 both claim
    // Planvarsel and hold different data, so a folder named Planvarsel answers for at most one of them and there is no
    // way to tell which.
    const claimants = altinnStudioApps.filter((entry) => entry.dataType === app.dataType);
    const files = claimants.length === 1 ? await readExampleFilesFromDisk(path.join(exampleDataDir(), "forms", app.dataType)) : [];
    if (files.length > 0) {
        return { files, error: null };
    }

    // Nothing anywhere. That is a plain absence for an app the testmotor holds no data for, and a failure only if
    // the testmotor could not be asked, in which case we never learnt whether it holds this app at all.
    return { files: [], error: testmotorError };
}

/**
 * One app's Nynorsk main form examples, for an app the testmotor says keeps them. Nothing thrown escapes: a failure
 * is logged and answered as no files, so it costs the Nynorsk examples and not the Bokmål ones read alongside.
 *
 * @async
 * @param {Object} app - The catalogue entry, for the log.
 * @param {string} appId - As `testmotorAppId` gives it.
 * @returns {Promise<Array<{name: string, contents: string, lang: "nn"}>>}
 */
async function readNynorskExampleFiles(app, appId) {
    try {
        return (await fetchTestmotorFormXml(appId, { lang: "nn" })).map((file) => ({ ...file, lang: "nn" }));
    } catch (error) {
        log.error({
            scope: `${app.appOwner}/${app.appName}`,
            category: "Testmotor Nynorsk examples not fetched",
            message: app.dataType,
            detail: error.message
        });
        return [];
    }
}

/**
 * Validates a set of example files against their data type's schema in Altinn Studio and converts them to JSON.
 *
 * @async
 * @param {Object} params
 * @param {string} params.appOwner - The owner of the repository holding the schema.
 * @param {string} params.appName - The repository holding the schema.
 * @param {string} params.dataType - The data type the files belong to.
 * @param {Array<{name: string, contents: string, lang?: "nb"|"nn"}>} params.files - The files to convert, in the order
 *   to keep them. A file without `lang` is Bokmål.
 * @param {string} [params.label="example"] - What to call these files in the log.
 * @returns {Promise<{files: ExampleFile[], error: string|null}>} The error is set when the schema itself could not
 *   be fetched or parsed, which costs every file rather than one.
 */
async function convertExampleFiles({ appOwner, appName, dataType, files, label = "example" }) {
    if (files.length === 0) {
        return { files: [], error: null };
    }

    const scope = `${appOwner}/${appName}`;
    const skipped = `${files.length} ${label} file${files.length === 1 ? "" : "s"} could not be validated.`;
    const xmlSchema = await fetchXmlSchemaFromAltinnStudio(appOwner, appName, dataType);
    if (!xmlSchema) {
        log.error({
            scope,
            category: "Schema not found — example files skipped",
            message: xmlSchemaFilePath(dataType),
            detail: skipped
        });
        return { files: [], error: `${xmlSchemaFilePath(dataType)} could not be read from Altinn Studio, so the examples could not be validated.` };
    }

    // Parsed once for the whole set rather than once per file. A schema that cannot be parsed is reported like one
    // that could not be fetched: the files are fine, and saying so once beats blaming each of them in turn.
    let schema;
    try {
        schema = compileXmlSchema(xmlSchema);
    } catch (error) {
        log.error({ scope, category: "Schema unreadable — example files skipped", message: xmlSchemaFilePath(dataType), detail: skipped });
        return {
            files: [],
            error: `${xmlSchemaFilePath(dataType)} could not be parsed as a schema (${error.message}), so the examples could not be validated.`
        };
    }

    return {
        files: files.map((file) => convertExampleFile({ scope, dataType, ...file, schema })).filter((file) => file !== null),
        error: null
    };
}

/**
 * One app's main form examples, as a single entry naming the app.
 *
 * Nothing thrown escapes: individual files are handled by convertExampleFile, so this catches what fails for the app
 * as a whole (an unreadable directory, or a schema fetch that threw instead of answering null) and turns it into an
 * entry carrying the reason.
 *
 * @async
 * @param {Object} app - The catalogue entry.
 * @param {Object} sources - As for readMainFormExampleFiles.
 * @returns {Promise<ExampleDataEntry>}
 */
async function mainFormExampleEntry(app, sources) {
    const { appOwner, appName, dataType } = app;
    try {
        const source = await readMainFormExampleFiles(app, sources);
        const converted = await convertExampleFiles({ appOwner, appName, dataType, files: source.files });
        return { appOwner, appName, dataType, error: source.error ?? converted.error, files: converted.files };
    } catch (error) {
        log.error({ scope: `${appOwner}/${appName}`, category: "Example data not processed", message: dataType, detail: error.message });
        return { appOwner, appName, dataType, error: error.message, files: [] };
    }
}

/**
 * One subform's examples as one app holds them, filed under that app.
 *
 * The testmotor files subform examples per app, and the same subform can hold different files under different apps: DispensasjonssoeknadDataV1 does under disp-v1 and fts-v1. So the entry names the app it was read through, and the schema comes from that app's repository as well.
 *
 * The rules for what is available are the main form's. When the testmotor's app listing could not be read, the entry carries that reason rather than making a request per subform that would fail the same way. An app the testmotor does not hold has no subform examples either, which is an absence and not a failure.
 *
 * @async
 * @param {Object} app - The catalogue entry declaring the subform.
 * @param {string} dataType - The subform's data type.
 * @param {Object} sources - As for readMainFormExampleFiles.
 * @returns {Promise<ExampleDataEntry>} An entry carrying the reason when the subform could not be processed at all,
 *   which costs that one subform rather than the app it was reached through.
 */
async function subformExampleEntry(app, dataType, { testmotorApps, testmotorError }) {
    const { appOwner, appName } = app;
    const scope = `${appOwner}/${appName}`;
    if (!testmotorApps) {
        return { appOwner, appName, dataType, error: testmotorError, files: [] };
    }

    let files = [];
    const appId = testmotorAppId(app);
    if (testmotorApps.some((entry) => entry.appId === appId)) {
        try {
            files = await fetchTestmotorSubformXml(appId, dataType);
        } catch (error) {
            log.error({ scope, category: "Testmotor subform examples not fetched", message: dataType, detail: error.message });
            return { appOwner, appName, dataType, error: error.message, files: [] };
        }
    }

    try {
        const converted = await convertExampleFiles({ appOwner, appName, dataType, files, label: "subform example" });
        return { appOwner, appName, dataType, error: converted.error, files: converted.files };
    } catch (error) {
        log.error({ scope, category: "Subform example data not processed", message: dataType, detail: error.message });
        return { appOwner, appName, dataType, error: error.message, files: [] };
    }
}

/**
 * One app's entries: its main form, then each subform it declares, in that order.
 *
 * @async
 * @param {Object} app - The catalogue entry.
 * @param {Object} sources - As for readMainFormExampleFiles.
 * @returns {Promise<ExampleDataEntry[]>}
 */
async function appExampleEntries(app, sources) {
    const subForms = app.subForms ?? [];
    return Promise.all([mainFormExampleEntry(app, sources), ...subForms.map((subForm) => subformExampleEntry(app, subForm.dataType, sources))]);
}

/**
 * Every example the dashboard can offer: each tracked app's main form, and each subform as each app declaring it holds it.
 *
 * The main forms come from the FtPB testmotor rather than from disk, because it re-stamps the date fields on every
 * request and a copy committed here goes stale within a fortnight (see `api/utils/testmotorClient.mjs`). The
 * testmotor is keyed by app id, which is why an entry names the app and not only the data type:
 * varselplanoppstart-v3 and varselplanoppstart-v4 are both filed under Planvarsel and hold different files.
 *
 * Iterating the catalogue rather than the example folders is what makes that possible. It also means an app with
 * no examples at all still gets an entry, and that an app's subforms are its own rather than those of whichever
 * app happened to claim its data type first.
 *
 * Nothing here throws. An app whose examples could not be fetched gets an entry carrying the reason, so the
 * dashboard can say "could not be fetched" where it would otherwise say nothing at all and look like "none".
 *
 * @async
 * @function
 * @returns {Promise<ExampleDataEntry[]>} One entry per tracked app and one per subform each app declares, in catalogue
 *   order.
 */
export async function getJsonExampleData() {
    let testmotorApps = null;
    let testmotorError = null;
    try {
        testmotorApps = await fetchTestmotorApps();
    } catch (error) {
        // One report for the run, rather than the same message repeated under every app. The apps carry it too,
        // because that is the copy the dashboard can put next to the picker that has nothing in it.
        testmotorError = error.message;
        log.error({ scope: "testmotor", category: "Testmotor not reached", detail: error.message });
    }

    const sources = { testmotorApps, testmotorError };

    // Each app's entries are collected together, its main form alongside the subforms it declares, since subforms carry
    // their own schemas and their own files and are worth having even when the main form examples could not be had.
    // The apps are flattened in catalogue order afterwards, so running them together changes how long this takes and
    // nothing about what comes out of it.
    const entriesPerApp = await Promise.all(altinnStudioApps.map((app) => limitExampleDataApp(() => appExampleEntries(app, sources))));

    return entriesPerApp.flat();
}
