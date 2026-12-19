# foc-observer server

Private HTTP API server and remote MCP endpoint for FOC observability. Not published to npm, runs in Docker.

## What it does

- **REST API** on port 17824: SQL queries, live contract state, DealBot metrics proxy, proving health proxy
- **Remote MCP endpoint** at `/mcp`: Streamable HTTP transport for Claude.ai and other MCP clients
- **22 MCP tools** with embedded domain knowledge about the FOC protocol

## Data sources

| Source | Connection | What it provides |
|--------|-----------|------------------|
| Postgres (calibnet + mainnet) | Bridge network | all indexed event tables from Ponder |
| Lotus RPC (via socat proxy) | Configured RPC endpoint | Live contract state (eth_call) |
| BetterStack ClickHouse | HTTPS | DealBot deal/retrieval Prometheus metrics |
| Goldsky subgraph | HTTPS | Independent cross-check of PDP proving health |
| DealBot REST API | HTTPS | Failure error classification |

Caller SELECT results are size-checked before transfer from PostgreSQL. `EXPLAIN` is a utility command: the server checks the size of the returned plan after the driver receives it. Both paths use the SQL input and transaction limits. Response limits do not bound PostgreSQL work, so `generate_series` and array, JSON and string aggregation are disabled. Numeric aggregates remain available. Return separate rows and aggregate in the client.

## Readiness

`GET /ready` returns 200 when every enabled network passes the startup role checks and has full SELECT access to every event view in the server's manifest. Each view must be a direct projection from the same source schema as the published `_ponder_checkpoint` view. The check uses catalog dependencies and requires no SELECT grant on the checkpoint. A mixed publication, missing view, disallowed grant or database error returns 503.

Use `GET /status` for per-network diagnostics. Check RPC calls and checkpoint progress separately.

## Development

```bash
npm ci
npm run build    # Copies shared files (system-context, schema-defs, table-metadata) then compiles
npm test         # 115+ offline tests, no services needed
npm start        # Starts on FOC_SERVER_PORT (requires Postgres, Lotus, .env configured)
```

## Container image

The [Server Image workflow](../.github/workflows/server-image.yml) publishes `ghcr.io/filozone/foc-observer-server` with `master` and `sha-<commit>` tags. Deployment manifests can pin the digest printed in the workflow summary. Use the [database grant manifest](../postgres/public-relations.sql) from the same commit.

## Key source files

| File | Purpose |
|------|---------|
| `src/mcp-handler.ts` | 22 MCP tools via `registerTool()` |
| `src/routes.ts` | REST API endpoints |
| `src/ponder-client.ts` | Postgres queries with SQL validation and security |
| `src/contract-reader.ts` | Live contract reads via viem (`eth_call` to deployed proxies) |
| `src/betterstack-client.ts` | BetterStack ClickHouse queries for DealBot metrics |
| `src/subgraph-client.ts` | Goldsky PDP Explorer subgraph queries |
| `src/networks.ts` | Network config with env var overrides |
| `src/system-context.ts` | Copied from `shared/`, agent domain knowledge |
| `src/schema-defs.ts` | Copied from `indexer/src/`, table definitions (single source of truth) |
| `src/table-metadata.ts` | Copied from `shared/`, formats schema-defs for agent context |

## Configuration

All via environment variables. See `../.env.example` for the full list. Key variables for the default Compose layout:

- `FOC_SERVER_PORT`: HTTP port
- `FOC_ENABLED_NETWORKS`: Comma-separated list of networks served. Defaults to `calibnet,mainnet`. Set `mainnet` or `calibnet` for a single-network deployment.
- `FOC_LOG_SQL_TEXT`: Defaults to `true`. Set to `false` to omit SQL excerpts and extracted table names. Timing, row counts and result sizes are retained. Failed queries always omit excerpts and table names.
- `FOC_API_URL`: Required HTTP(S) base URL included in MCP instructions. Supply a URL without credentials, a query string or a fragment. The server checks it before listening.
- Set `FOC_CALIBNET_QUERY_DATABASE_URL` or `FOC_MAINNET_QUERY_DATABASE_URL` for each enabled network. Use PostgreSQL 17 or later and log in as `foc_observer_query` with `USAGE` on the views schema and `SELECT` on the published event views.
- `FOC_DB_MODE` applies to all enabled networks. Both modes reject privileged logins and application write grants, run read-only transactions and use the same event allow-list. Startup and [readiness](#readiness) verify the published views. Queries trust the administrator and indexer to maintain those views between checks.
  - `strict` (default) requires a dedicated login with no role memberships, temporary-table privileges or application reads beyond the event views. Compose provisions this mode.
  - `relaxed` allows extra reads on primaries and replicas and accepts the default `PUBLIC` temporary-table grant. Use direct grants or inherit [`pg_read_all_data`](https://www.postgresql.org/docs/17/predefined-roles.html) without admin rights or further memberships. Only grant this role if the login can be trusted with current and future data in every database it can access.
- `FOC_CALIBNET_RPC_URL` / `FOC_MAINNET_RPC_URL`: Lotus RPC endpoints
- `BETTERSTACK_CH_USER` / `BETTERSTACK_CH_PASSWORD`: Optional, enables DealBot metrics

### Custom views schema

Set these on the server process when connecting to an externally provisioned views schema. They apply to every enabled network. Each network takes its own database URL and RPC URL.

- `FOC_DB_VIEWS_SCHEMA`: Schema containing the published event views. Defaults to `public`.
- `FOC_DB_SOURCE_SCHEMA_PATTERN`: PostgreSQL regular expression for allowed backing schemas. Defaults to `^data_v[0-9]+$`. Use an anchored pattern to limit access to schemas for this indexer.
- `FOC_DB_INDEXER_OWNER`: Optional override for the expected PostgreSQL owner of the views and backing tables. If set, the role must exist at startup. Defaults to `ponder` for `public` and to the view schema's owner for custom schemas.

For FilOzone, set `FOC_DB_VIEWS_SCHEMA=foc-observer` and `FOC_DB_SOURCE_SCHEMA_PATTERN=^foc-observer-[a-z0-9]{1,10}$`. If the views schema has a different owner from the indexer's objects, set `FOC_DB_INDEXER_OWNER=indexer` as well.
