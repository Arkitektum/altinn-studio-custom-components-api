# `api/utils`

Helpers used by [`app.mjs`](../app.mjs), the getters in [`scripts/functions.mjs`](../scripts/functions.mjs) and the drift check. Each file does one job and has its own test.

## Contents

| Path                            | What it holds                                                                                                                          |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `altinnAppFrontendVersions.mjs` | Reads the app-frontend CSS and JS versions from an app's `Index.cshtml`                                                                |
| `boundedBody.mjs`               | Reads a response body as text, giving up past 20 MB                                                                                    |
| `cache.mjs`                     | `createCachedFunction`, which reuses an answer for a TTL but does not keep one hit by a transient failure                              |
| `concurrencyLimiter.mjs`        | A gate that runs at most a set number of tasks at once, shared by all requests to Altinn Studio                                        |
| `exampleFiles.mjs`              | Reads the example XML in [`api/data/exampleData`](../data/exampleData/) (or `EXAMPLE_DATA_DIR`): file order and labels                 |
| `hostCheck.mjs`                 | Accepts a request only when its Host header names this server (IP addresses, localhost and `ALLOWED_HOSTS`)                            |
| `logger.mjs`                    | Run-scoped logging: events are collected per request and printed as one report, and kept for `/api/diagnostics`                        |
| `nugetPackageVersion.mjs`       | Reads a NuGet package's version from a `.csproj` file                                                                                  |
| `packageFiles.mjs`              | Fetches and keeps files of published versions of the components package for `/api/packageFiles`                                        |
| `settings.mjs`                  | Environment settings read by more than one module (`CACHE_TTL_MS`, `REQUEST_TIMEOUT_MS`)                                               |
| `stripJsonComments.mjs`         | Removes `//` comments from JSON                                                                                                        |
| `testmotorClient.mjs`           | This repository's setup of `@arkitektum/ftpb-testmotor-client`: the testmotor URL (`TESTMOTOR_URL`) and the functions the getters call |
| `xmlToJsonConverter.mjs`        | Validates example XML against an app's XSD and converts it to JSON                                                                     |
| `xsdValueTypes.mjs`             | Reads an XSD: which values are numbers or booleans, and its fields for the subform data model comparison                               |

Tests sit next to each file as `<name>.test.mjs`.
