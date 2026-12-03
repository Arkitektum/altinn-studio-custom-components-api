# `api`

The source of the API: an Express server that backs the Statistics dashboard in the custom components repository. How to run it and what each endpoint returns is in the [root README](../README.md), and how the parts fit together is in [ARCHITECTURE.md](../ARCHITECTURE.md).

## Contents

| Path                   | What it holds                                                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------ |
| [`data/`](data/)       | The tracked app list, the package sources checked for new versions, and the example data kept on disk              |
| [`scripts/`](scripts/) | The getters behind the endpoints, and the catalogue drift check (`yarn drift`)                                     |
| [`utils/`](utils/)     | Helpers the getters use: caching, logging, request limits, XML and XSD handling, the testmotor client              |
| `index.mjs`            | The entry point (`yarn start`): loads `.env`, reads `API_PORT` and `API_HOST`, and starts listening                |
| `app.mjs`              | `createApp()`: builds the Express app with the Host check, CORS, caching and every `/api` route, without listening |

Tests sit next to the code they cover as `*.test.mjs` and run with `yarn test` (`node --test`). In this folder, `endpoints.test.mjs` checks the routes with every upstream stubbed, `smoke.test.mjs` starts the server in a child process, and `relatedRepositories.test.mjs` checks this repository's row in the related repositories table in ARCHITECTURE.md against `package.json`.
