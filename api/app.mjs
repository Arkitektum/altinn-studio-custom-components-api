// Dependencies
import "dotenv/config";
import cors from "cors";
import express from "express";

// Local functions
import {
    PackageVersionNotFoundError,
    createPackageFileStore,
    isPackageVersion,
    isServedPackageFile,
    packageFileContentType
} from "./utils/packageFiles.mjs";
import { allowedHostsSetting, isAllowedHost } from "./utils/hostCheck.mjs";
import {
    getAltinnStudioForms,
    getAppResourceFileText,
    getAppResourceValues,
    getApplicationMetadata,
    getDisplayLayouts,
    getJsonExampleData,
    getLatestPackageVersions,
    getPackageVersions,
    getSubformDataModels,
    supportedResourceLanguage
} from "./scripts/functions.mjs";
import { getDiagnostics, withRunLog } from "./utils/logger.mjs";
import { cacheTtlMs as cacheTtlSetting } from "./utils/settings.mjs";
import { createCachedFunction } from "./utils/cache.mjs";

/**
 * The API, wired up but not listening.
 *
 * Kept apart from starting the process so the endpoints can be exercised without binding a port: the routing, the
 * CORS restriction, and the shape every handler shares. Building it here also means the caches below are created
 * once per app rather than once per process, so a test can have a clean one.
 *
 * @returns {import("express").Express} The configured application.
 */
export function createApp() {
    const app = express();

    // Each endpoint below re-fetches from Altinn Studio / npm / disk for every tracked app. Cache the expensive
    // getters so repeated "Synchronize" runs within a session don't re-fan-out. The TTL is short so an intentional
    // re-sync after editing an app still reflects the changes; tune or disable via CACHE_TTL_MS (0 disables).
    const cacheTtlMs = cacheTtlSetting();

    const cachedGetDisplayLayouts = createCachedFunction(getDisplayLayouts, { ttlMs: cacheTtlMs });
    const cachedGetPackageVersions = createCachedFunction(getPackageVersions, { ttlMs: cacheTtlMs });
    const cachedGetLatestPackageVersions = createCachedFunction(getLatestPackageVersions, { ttlMs: cacheTtlMs });
    const cachedGetAppResourceValues = createCachedFunction(getAppResourceValues, { ttlMs: cacheTtlMs });
    const cachedGetApplicationMetadata = createCachedFunction(getApplicationMetadata, { ttlMs: cacheTtlMs });
    const cachedGetJsonExampleData = createCachedFunction(getJsonExampleData, { ttlMs: cacheTtlMs });
    const cachedGetSubformDataModels = createCachedFunction(getSubformDataModels, { ttlMs: cacheTtlMs });

    // Warn loudly at startup if the Gitea token is missing, since every Altinn Studio fetch depends on it.
    if (!process.env.GITEA_TOKEN || !process.env.GITEA_TOKEN.trim()) {
        console.warn(
            "⚠️ GITEA_TOKEN is not set. Requests for Altinn Studio data (layouts, metadata, resources, schemas) will fail. Add it to .env (see .env.sample)."
        );
    }

    // First, so a request by a name that is not ours is refused before any endpoint runs. See utils/hostCheck.mjs.
    const allowedHosts = allowedHostsSetting();
    app.use((req, res, next) => {
        if (!isAllowedHost(req.headers.host, allowedHosts)) {
            res.status(403).json({ error: "Host not allowed. Add it to ALLOWED_HOSTS to reach the API by that name." });
            return;
        }
        next();
    });

    // This API proxies private Altinn Studio content using a Gitea token, so restrict CORS to the local dev client
    // (default: the webpack dev server on port 9000). Override with CLIENT_ORIGIN.
    const allowedOrigin = process.env.CLIENT_ORIGIN || "http://localhost:9000";
    app.use(cors({ origin: allowedOrigin }));

    /**
     * Registers a GET endpoint that answers with JSON.
     *
     * Every endpoint below is the same eight lines around a different getter, and the parts that are easy to get wrong
     * are the parts they share: a handler whose rejection is not caught takes the process down under Express, and a
     * handler that reports the failure only to the terminal leaves the dashboard with nothing to show. Writing the shape
     * once means a new endpoint cannot be added without them.
     *
     * `get` is handed the request and is expected to be a closure rather than a bare cached getter: the cached getters
     * are keyed on their arguments, so passing one directly would put the whole request object into its cache key.
     *
     * @param {string} path - The route to register.
     * @param {Object} options
     * @param {(req: import("express").Request) => unknown} options.get - Produces the payload, or throws.
     * @param {string} options.failure - What went wrong, in the terminal and in the 500 body alike.
     * @param {string} [options.runLog] - Report headline. Left out for endpoints that do no work worth reporting.
     */
    function jsonEndpoint(path, { get, failure, runLog }) {
        app.get(path, async (req, res) => {
            try {
                res.json(runLog ? await withRunLog(runLog, () => get(req)) : await get(req));
            } catch (error) {
                console.error(`${failure}:`, error);
                res.status(500).json({ error: failure });
            }
        });
    }

    jsonEndpoint("/api/displayLayouts", {
        runLog: "Display layouts",
        failure: "Failed to fetch display layouts",
        get: () => cachedGetDisplayLayouts()
    });

    jsonEndpoint("/api/packageVersions", {
        runLog: "Package versions",
        failure: "Failed to fetch package.json files",
        get: () => cachedGetPackageVersions()
    });

    jsonEndpoint("/api/latestPackageVersions", {
        runLog: "Latest package versions",
        failure: "Failed to fetch latest package versions",
        get: () => cachedGetLatestPackageVersions()
    });

    jsonEndpoint("/api/appResources", {
        runLog: "App resources",
        failure: "Failed to fetch app resource values",
        // Narrowed before it is cached, not after: the cache is keyed on the argument, so handing it the query value as
        // it arrived would give every spelling of an unsupported language a fan-out and an entry of its own.
        get: (req) => cachedGetAppResourceValues(supportedResourceLanguage(req.query.language))
    });

    jsonEndpoint("/api/altinnStudioForms", {
        failure: "Failed to fetch Altinn Studio forms",
        get: () => getAltinnStudioForms()
    });

    jsonEndpoint("/api/exampleData", {
        runLog: "Example data",
        failure: "Failed to fetch example data",
        get: () => cachedGetJsonExampleData()
    });

    jsonEndpoint("/api/applicationMetadata", {
        runLog: "Application metadata",
        failure: "Failed to fetch application metadata",
        get: () => cachedGetApplicationMetadata()
    });

    jsonEndpoint("/api/subformDataModels", {
        runLog: "Subform data models",
        failure: "Failed to fetch subform data models",
        get: () => cachedGetSubformDataModels()
    });

    // The files of a published version of the components package, for the upgrade preview on the Display layouts page,
    // which draws a form with the version an app has installed. Not JSON, so not a jsonEndpoint. Only full version
    // numbers and the few files the preview loads are answered; see utils/packageFiles.mjs.
    const packageFiles = createPackageFileStore();
    app.get("/api/packageFiles/:version/:fileName", async (req, res) => {
        const { version, fileName } = req.params;
        if (!isPackageVersion(version) || !isServedPackageFile(fileName)) {
            res.status(404).json({ error: "No such package file" });
            return;
        }
        try {
            const content = await packageFiles.getFile(version, fileName);
            if (!content) {
                res.status(404).json({ error: `Version ${version} of the package has no ${fileName}` });
                return;
            }
            res.set({
                "Content-Type": packageFileContentType(fileName),
                "Cache-Control": "public, max-age=31536000, immutable",
                "X-Content-Type-Options": "nosniff"
            });
            res.send(content);
        } catch (error) {
            if (error instanceof PackageVersionNotFoundError) {
                res.status(404).json({ error: error.message });
                return;
            }
            console.error("Failed to fetch package files:", error);
            res.status(502).json({ error: "Failed to fetch package files" });
        }
    });

    // One tracked app's resource file as stored, for the statistics' copy of it without the entries that repeat the
    // package's text. Not cached: it is fetched when someone asks for that copy, and should be the file as it is now.
    app.get("/api/appResourceFile/:appOwner/:appName/:language", async (req, res) => {
        const { appOwner, appName, language } = req.params;
        try {
            const text = await getAppResourceFileText(appOwner, appName, language);
            if (text === null) {
                res.status(404).json({ error: `No resource.${language}.json for a tracked app ${appOwner}/${appName}` });
                return;
            }
            res.set({ "Content-Type": "application/json; charset=utf-8", "X-Content-Type-Options": "nosniff" });
            res.send(text);
        } catch (error) {
            console.error("Failed to fetch the app resource file:", error);
            res.status(502).json({ error: "Failed to fetch the app resource file" });
        }
    });

    // Reports what the data endpoints last ran into. Nothing fetches this yet: the Statistics dashboard does not call it,
    // so a failure reaches a person only through the terminal, or through the `error` that /api/exampleData carries on the
    // entries it could not fill. Deliberately given no runLog: it does no work of its own, and polling it would otherwise
    // print a report line per request.
    jsonEndpoint("/api/diagnostics", {
        failure: "Failed to build diagnostics",
        get: () => getDiagnostics()
    });

    return app;
}
