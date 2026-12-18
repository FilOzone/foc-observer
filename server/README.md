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

`GET /ready` returns 200 when every enabled network has all the views in this
server's event manifest with full SELECT access and passes the startup role
checks. Within each network, readable views must point to the same source
schema as the published `_ponder_checkpoint` view. This check uses catalog
dependencies and requires no SELECT grant on the checkpoint. A mixed
publication, missing view, unexpected grant or database error returns 503.
Use `GET /status` for per-network diagnostics. Check RPC calls and checkpoint
progress separately.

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
- `FOC_CALIBNET_QUERY_DATABASE_URL` / `FOC_MAINNET_QUERY_DATABASE_URL`: Required for the corresponding enabled network. Connections for every query, as the restricted `foc_observer_query` role. The server checks the role at startup and exits unless the connection logged in and runs as `foc_observer_query`, readable relations match the configured policy, and the role has no memberships, application schema creation privileges or write access
- `FOC_CALIBNET_RPC_URL` / `FOC_MAINNET_RPC_URL`: Lotus RPC endpoints
- `BETTERSTACK_CH_USER` / `BETTERSTACK_CH_PASSWORD`: Optional, enables DealBot metrics

### Custom views schema

Set these on the server process when connecting to an externally provisioned views schema. They apply to every enabled network. Each network takes its own database URL and RPC URL.

- `FOC_DB_VIEWS_SCHEMA`: Schema containing the published event views. Defaults to `public`.
- `FOC_DB_SOURCE_SCHEMA_PATTERN`: PostgreSQL regular expression for allowed backing schemas. Defaults to `^data_v[0-9]+$`. Use an anchored pattern to limit access to schemas for this indexer.
- `FOC_DB_INDEXER_OWNER`: Optional override for the expected PostgreSQL owner of the views and backing tables. If set, the role must exist at startup. Defaults to `ponder` for `public` and to the view schema's owner for custom schemas.

For FilOzone, set `FOC_DB_VIEWS_SCHEMA=foc-observer` and `FOC_DB_SOURCE_SCHEMA_PATTERN=^foc-observer-[a-z0-9]{1,10}$`. If the views schema has a different owner from the indexer's objects, set `FOC_DB_INDEXER_OWNER=indexer` as well.

Provision `foc_observer_query` with `USAGE` on the views schema and `SELECT` on the allowed views before starting the server. The startup check uses the role's effective privileges, including privileges inherited from PostgreSQL's `PUBLIC` role.

### Shared PostgreSQL hot standbys

`FOC_DB_MODE` defaults to `strict`. Select `shared-standby` only for physical
read replicas. Startup and every pool checkout require PostgreSQL to be in
recovery. A promoted connection is discarded. A primary with read-only
transactions does not qualify.

This mode accepts the default `PUBLIC` temporary-table privilege because hot
standbys prohibit temporary tables. With a custom views schema it also accepts
default `USAGE` on `public` when that schema is empty or contains only the
superuser-owned `pg_stat_statements` extension and its members. Default
privilege records do not count as schema objects. The database login can
see the extension's two statistics views. Neither view is exposed through
the SQL validator or table discovery. Keep the login scoped to the replica
service and verify its server certificate.

For a dedicated custom views schema, the publisher can set default SELECT
grants so Ponder can recreate views without manual reauthorization. The
database login will also gain access to future tables and views created
there by that publisher. Keep unrelated data outside the publication schema.

In this mode the two Ponder views `_ponder_meta` and `_ponder_checkpoint` may
be readable if they pass the same owner and direct-projection checks as event
views. Neither is a valid MCP or REST SQL target. Other unexpected readable
relations fail startup and readiness.
