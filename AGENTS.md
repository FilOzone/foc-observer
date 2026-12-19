# foc-observer agent guide

foc-observer indexes the contract events of FOC (Filecoin Onchain Cloud) into Postgres and serves them, with live contract state and service-quality metrics, to AI agents over MCP and to people over REST. Deployments are public and unauthenticated, and anyone can run SQL against them, so the query path is a security boundary as much as a feature.

Current code, CI and the linked repository documentation are authoritative.

## Where foc-observer sits

- **Indexed contracts.** FilecoinPay, PDPVerifier, FilecoinWarmStorageService (FWSS), ServiceProviderRegistry, SessionKeyRegistry, FilBeam and PoRep Market on Filecoin mainnet and calibnet, plus the Storacha FWSS fork, which is wound down and kept for its history. Sources and ABIs come from [filecoin-services](https://github.com/FilOzone/filecoin-services), which also vendors the [pdp](https://github.com/FilOzone/pdp) and [filecoin-pay](https://github.com/FilOzone/filecoin-pay) ABIs.
- **Indexer.** A Ponder app (`indexer/`) built on [filecoin-ponder](https://github.com/FilOzone/filecoin-ponder), a fork that handles Filecoin null rounds, the FVM's saturated logs bloom and gateway lookback limits. The indexer installs the fork from npm as an alias for `ponder` (`indexer/package.json`), so a fork change reaches it only through a new release and a dependency bump.
- **Other sources.** The server reads live contract state from Lotus RPC (`eth_call` through viem), DealBot metrics from BetterStack ClickHouse and the DealBot REST API, and proving data from the PDP Explorer subgraph on Goldsky, which it uses as a cross-check on its own proving computation.
- **Consumers.** MCP clients connect to `/mcp` directly or through the stdio proxy in the published [`@filoz/foc-observer`](client/) package; dashboards and scripts use REST. Agents that query the data get their protocol knowledge from `shared/system-context.ts`. That file is the context for using the data; this one is for changing the code.

## Orientation

- `server/` is the HTTP server (Hono), built into a Docker image.
  - `main.ts`: startup, including the query-role check.
  - `routes.ts` (REST) and `mcp-handler.ts` (MCP tools, registered with `registerTool`).
  - `sql-validator.ts`: the allow-list every SQL query passes.
  - `ponder-client.ts`: Postgres access. `querySql` runs caller SQL, `queryInternal` runs the server's own SQL, `checkQueryRole` inspects the connected role.
  - `proving-client.ts`: proving health computed from `pdp_*` events.
  - `inputs.ts`: parsers for caller-supplied identifiers. `public-error.ts` separates client diagnostics from backend failures.
  - `upstream.ts`: bounded reads, caches and request coalescing for external services.
  - `contract-reader.ts`, `subgraph-client.ts`, `betterstack-client.ts`, `dealbot-client.ts`: the other sources.
  - `tripwires.ts`: warnings attached to `query_sql` results for recurring query mistakes.
  - `logger.ts`: structured JSON logs.
- `client/` is `@filoz/foc-observer` on npm: an MCP stdio proxy and CLI that forwards to a server; domain knowledge stays on the server.
- `shared/` holds `system-context.ts` (MCP startup instructions and complete protocol guide) and `table-metadata.ts` (field notes for schema discovery).
- `indexer/` is the Ponder app. Read `indexer/AGENTS.md` before changing it.
- `postgres/` holds `provision.sh` and `bootstrap.sql`, which the `postgres-query-role` Compose one-shot runs to create the restricted query role and its grants. `generate-public-relations.mjs` generates the `public-relations.sql` manifest from the indexer schema.
- `docker-compose.yml` runs everything: two Postgres instances, two indexers, `lotus-proxy`, the provisioning one-shot and the server.

`npm run prebuild` in `server/` copies `shared/*.ts` and `indexer/src/schema-defs.ts` into `server/src/`. Those copies are gitignored and the server Dockerfile copies from the canonical paths, so edit only the originals.

## Security constraints

Every REST route and MCP tool is public and unauthenticated. Treat every path parameter, query parameter, header, tool argument and SQL string as hostile.

- **Caller input never becomes query text.** The server's SQL takes values as `$n` parameters through `queryInternal(sql, params)`. Parse a caller identifier before use with `inputs.ts` (`parseAddress`, `parseUint256`, `parseWeeks`) or an equally strict check. Anything that has to go into GraphQL text, a ClickHouse query or an upstream URL needs a parser first, because those paths don't bind parameters. The only dynamic SQL text is fixed fragments the server selects by key, such as `PROVING_FILTERS` in `proving-client.ts`.
- **All event-table SQL goes through `validateSql`**, whoever wrote it. `PonderClient` uses fixed catalog queries for `listTables`, `describeTable` and `checkQueryRole` with bound parameters.
- **The validator is an allow-list**: statement types, syntax node types (`ALLOWED_NODE_TYPES`), functions (`ALLOWED_FUNCTIONS`, plus `SQL_SYNTAX_FUNCTIONS` for standard SQL forms such as `EXTRACT`), cast and column types (`ALLOWED_TYPES`), and tables (the keys of `TABLES` in `schema-defs.ts`, plus CTE names in scope). Extending any of these is a security decision. An addition must not read the system catalogs or other schemas, resolve object names (the `reg*` types, `to_regclass`), execute a string as SQL (`query_to_xml`), touch files, large objects or other sessions, change settings (`set_config`), sleep or take locks. Add a test that rejects the dangerous use and one that accepts the legitimate one.
- **Names resolve the way Postgres resolves them.** An unqualified table, function or type name is looked up in `pg_catalog` before the configured views schema, so any rule that allows a name has to match Postgres's scoping. CTE names are scoped per `SELECT` and registered after their own body, as in a non-recursive `WITH`.
- **The database role is the real boundary.** The server connects only through `FOC_<NETWORK>_QUERY_DATABASE_URL`, which has no default, and in strict mode `main.ts` exits unless `checkQueryRole` finds a connection that logged in as, and runs as, `foc_observer_query`, with no role memberships, no CREATE or TEMPORARY privilege, no schema access beyond the configured views schema, and no way to own or write to a table, column or sequence in any schema. Startup logs name the verified role and the RPC host, never a connection URL. Don't add a fallback to an owner connection, give the server owner credentials, or run DDL from the server. `postgres/bootstrap.sql` grants only public views from `postgres/public-relations.sql`. Regenerate the manifest with `node postgres/generate-public-relations.mjs` when `TABLES` changes. The provisioner installs the manifest and the `CREATE VIEW` trigger before Ponder starts. The provisioner checks for `ponder`-owned direct projections of matching `data_vN` tables in the default Compose layout. The server applies the same ownership and projection checks to its configured views schema and indexer owner.
- **Relaxed database reads.** The opt-in `relaxed` policy accepts extra read grants, inherited `pg_read_all_data` without administration or further memberships, and the `PUBLIC` temporary-table default. Both modes check the login, write privileges, event projections and checkpoint at startup and on `/ready`. Queries trust the administrator and indexer to maintain the published views between checks. Keep the same read-only transactions and event allow-list in both modes. Discovery is limited to readable event views in the configured schema.
- **Keep backend diagnostics private.** Only `InputError` and `PublicError` carry messages to callers. Use those for locally authored diagnostics, never for upstream bodies, driver messages or connection URLs.
- **Bound caller SQL.** REST SQL and MCP bodies are limited to 320 KiB; the SQL limit is 50,000 characters on both transports. The SELECT cursor checks each PostgreSQL text row against 4 MiB before transfer. Keep fetches bounded: a batch occupies driver memory alongside the accumulated result. The 10,000-row cap reports truncation; the row guard and 16 MiB compact result budget reject oversized results. PostgreSQL still evaluates each expression. Each network admits 12 active queries and 12 waiting checkouts. Pool acquisition times out after two seconds; the caller transaction has a 60-second deadline across fetches and each statement has a 30-second timeout. Keep the parser allow-list and reverse-proxy rate limits.

## Data model

- `indexer/src/schema-defs.ts` defines every table once. `ponder.schema.ts` maps it to Ponder tables, the discovery tools use it for table and column descriptions, and its keys are the validator's table allow-list.
- Event rows carry `id`, `tx_hash`, `block_number` and `timestamp`. Transaction fields (`tx_from`, `tx_value`, `gas_used`, `effective_gas_price`, `tx_to`, `tx_selector`, `status`) live in `tx_meta`, one row per transaction, written by `recordTx`. Join with `JOIN tx_meta USING (tx_hash)`.
- In Compose, each indexer writes to the versioned schema named by `<NETWORK>_DATA_SCHEMA` and creates matching views in `public`. For external deployments, `FOC_DB_VIEWS_SCHEMA` selects the published views and `FOC_DB_SOURCE_SCHEMA_PATTERN` can specify the allowed backing schemas. With a custom views schema, its owner is the expected indexer owner unless `FOC_DB_INDEXER_OWNER` is set. Queries use unqualified names so the live backing schema can change during a rollout.
- `fwss_*` tables key on `data_set_id` and `pdp_*` tables on `set_id`, which hold the same value. `rail_id` joins the `fp_*` tables, and `fwss_data_set_created.pdp_rail_id` links a dataset to its payment rail.
- Keep `get_system_context` within 64 KiB on the wire and startup instructions within 5 KiB. `server/test/system-context.test.ts` measures both over MCP. Preserve worked queries, identifiers and interpretation traps in the single-call guide. Trim repetition and obsolete history before cutting recipes; use `describe_table` for column details.

## Build and test

Run from the repository root with the current Node.js LTS release, matching CI's `lts/*`:

```sh
(cd server && npm ci && npm run build && npm test)
(cd client && npm ci && npm run build && npm test)
(cd indexer && npm ci && npm test && npm run codegen:calibnet && npm run typecheck)
```

`.github/workflows/test.yml` runs all three jobs. The indexer image workflow calls the same tests on the exact publication commit before writing to GHCR.

- `npm test` in `server/` doesn't run `prebuild`. Run `npm run prebuild` after editing `shared/` or `schema-defs.ts`.
- Offline tests mock `pg` and `fetch`. `npm run test:live` (`LIVE_TEST=1`) needs `FOC_CALIBNET_QUERY_DATABASE_URL` and a reachable Lotus RPC.
- `test/role-check.db.test.ts` runs `checkQueryRole` against real roles when `ROLE_CHECK_DATABASE_URL` names a superuser on a disposable cluster; it creates and drops roles. CI provides one. Locally: `docker run --rm -d -p 127.0.0.1:55432:5432 -e POSTGRES_PASSWORD=x postgres:18`, then `ROLE_CHECK_DATABASE_URL=postgres://postgres:x@127.0.0.1:55432/postgres npm test`. Run `npm run test:bootstrap` with the same URL after that suite, not concurrently: it exercises the real publication trigger and both suites create roles.
- `test/proving-client.test.ts` runs the provider and network queries against PostgreSQL when `PROVING_QUERY_DATABASE_URL` is set. Use the same disposable cluster as the role checks; the suite creates and drops its own database.
- A validator change can reject queries agents already rely on. Besides unit tests, replay real queries: in `docker compose logs --no-log-prefix foc-observer`, the `type: "sql"` entries without an `error` all passed the validator that was live when they ran.

Iterate with the smallest relevant test, and report the checks you didn't run.

## Deployment

| Component | Code source | Applying a change |
|---|---|---|
| `foc-observer` (server) | Built into the image | With the base Compose file, rebuild and recreate the service. For an image-pinned deployment, follow [REINDEX.md](REINDEX.md) and pair its image with the grant manifest. |
| `ponder-*` indexing code (`src/`, `abis/`, `ponder.schema.ts`) | Volume-mounted from the checkout | Picked up on the next restart, whatever its cause |
| `ponder-*` config and Ponder package (`ponder.config.ts`, `package.json`) | Built into the image | `docker compose build --no-cache ponder-<network>`, then `docker compose up -d --force-recreate ponder-<network>` |

- `docker compose up -d foc-observer` reruns the `postgres-query-role` one-shot, which reapplies the grants; `docker compose restart foc-observer` doesn't.
- **The checkout is the indexer deployment.** Ponder hashes its internal `BUILD_ID_VERSION`, the config, the schema and the indexing code. The package version alone doesn't change the build ID, but a release can change `BUILD_ID_VERSION`. On restart the indexer refuses a schema with a different build ID. Keep its image and mounted code matched to the live schema.
- Never set `PONDER_EXPERIMENTAL_DB=platform` in Compose. It disables that build-ID guard, so Ponder resumes a schema under code that didn't build it.

### Re-indexing

Follow the [single-network reindex runbook](REINDEX.md) for preflight, checkpoints, cutover, API verification and rollback. The [example override](compose.reindex.example.yaml) runs the candidate image without the live checkout's bind mounts.

### Client releases

`@filoz/foc-observer` releases through release-please (`.github/release-please-config.json`, `.github/workflows/release-please.yml`). Only commits that touch `client/` count: `feat` bumps the minor version, `fix` the patch, and other types appear in the changelog without releasing, so give client changes an accurate type. Merging the release PR tags `foc-observer-vX.Y.Z` and publishes through npm trusted publishing. Release-please owns the version in `client/package.json` and `client/CHANGELOG.md`; don't edit them by hand. Dispatching the workflow on a release tag republishes a release whose publish job failed.

## Logging

`logger.ts` writes JSON lines to stdout. Compose rotates the server logs. `mcp` records tool, duration and result size. Successful `sql` entries include up to 2,000 query characters and extracted table names (unless `FOC_LOG_SQL_TEXT=false`) and UTF-8 sizes for the compact SQL result (`resultBytes`) and its largest row (`maxRowBytes`). Limit failures record `limitHit`; failed queries omit SQL text and table names. `rest` records method, route pattern and status. `backend` records sanitized diagnostics. Under backpressure the logger drops entries rather than buffering them.

## Change hygiene

Add tests that would fail for a plausible regression. Report suspected vulnerabilities privately as the [FilOzone security policy](https://github.com/FilOzone/.github/blob/main/SECURITY.md) describes, never in a public issue or PR.

### Comments, docs and commit messages

- Write code comments and reference docs year-zero: describe the code as it is, as if it had always been this way. History (the old behaviour, the bug, the fix, the issue) goes in the commit message and PR description. In comments, words like "now", "previously", "used to", "no longer", "instead of" and "fixed" signal change narration; rewrite or delete. A link that explains a constraint that still applies stays.
- A comment earns its place by stating what a maintainer can't read from the code: intent, an invariant, a security or compatibility constraint, a surprising cost. Don't restate the code, the test name or the assertion; prefer one precise sentence.
- Commit messages and PR descriptions explain what changed and why, for a reviewer. Skip summaries of the diff, boilerplate sections and claims you haven't verified.
- Use Conventional Commits, `<type>(<scope>): <description>`, for commit subjects and PR titles. Scopes in use include `server`, `client`, `indexer`, `system-context` and `deps`.

## Reviewing changes

Read the relevant callers, schema definitions and tests before commenting, and verify assumptions against current code.

Priorities, in order:

1. Caller input reaching SQL, GraphQL, ClickHouse or upstream URL text, and any widening of the validator's allow-lists.
2. The query role and anything that handles database credentials.
3. Correctness of indexed data: handler output against `schema-defs.ts`, decoding, and whether the change needs a reindex.
4. Deployment safety: build-ID changes, mounts, and the order of steps a rollout needs.
5. Accuracy of what agents are told: `shared/system-context.ts`, tool descriptions, tripwires.
6. Tests.

Comment only on a concrete, plausible failure the change introduces: the triggering input or state, the wrong result, its consequence. Skip style preferences, speculative hardening, pre-existing problems and refactors without behavioural benefit. One exception: comments that narrate the change or restate the code count as defects here, so report them.

## Maintaining agent context

This file and `indexer/AGENTS.md` are maintained with the code. When a change makes one of them wrong, fix it in the same PR.

Each `AGENTS.md` has a sibling `CLAUDE.md` containing only `@AGENTS.md`, because by default Claude Code skips `AGENTS.md` files whenever a `CLAUDE.md` exists at or above its working directory. Add the pair together; put content in `AGENTS.md`, never in the `CLAUDE.md`.
