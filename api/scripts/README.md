# `api/scripts`

The work behind the API: the getters each `/api` route in [`app.mjs`](../app.mjs) calls, and a command line report run on its own.

## Contents

| Path                 | What it holds                                                                                                                                                                                                                                                                                                               |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `functions.mjs`      | The endpoint getters (`getDisplayLayouts`, `getPackageVersions`, `getLatestPackageVersions`, `getAppResourceValues`, `getAltinnStudioForms`, `getJsonExampleData`, `getApplicationMetadata`, `getSubformDataModels`), which read the tracked apps from Altinn Studio's Gitea, the package registries and the FtPB testmotor |
| `catalogueDrift.mjs` | `yarn drift`: compares the tracked app catalogue with the apps the testmotor holds and prints which apps have example data from the testmotor, from disk or from nowhere, and which declared subforms have none                                                                                                             |

Tests are `functions.test.mjs` and `catalogueDrift.test.mjs`, with `fetch` stubbed and the example data pointed at a temporary directory.
