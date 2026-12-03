# `api/data`

Static inputs to the API: which apps it tracks, which packages it checks for new versions, and the example data it reads from disk.

## Contents

| Path                           | What it holds                                                                                                                                    |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`exampleData/`](exampleData/) | Example form XML for the one main form the FtPB testmotor holds no data for                                                                      |
| `altinnStudioApps.mjs`         | The tracked apps, read from `@arkitektum/ftpb-app-catalogue` and renamed to `appOwner`/`appName` (add an app in the catalogue package, not here) |
| `packageSources.mjs`           | Where `/api/latestPackageVersions` looks up the newest versions: npm, GitHub and DIBK's NuGet feed                                               |

`altinnStudioApps.test.mjs` checks that every app and subform comes out with the field names this repository reads.
