/**
 * foc-observer HTTP API server.
 *
 * Serves two interfaces:
 * - REST API at /status, /sql, /providers, etc. (consumed by @filoz/foc-observer client)
 * - MCP endpoint at /mcp (Streamable HTTP transport for Claude.ai remote MCP connectors)
 */

import { serve } from "@hono/node-server"
import { Hono } from "hono"
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import { PonderClient } from "./ponder-client.js"
import { ContractReader } from "./contract-reader.js"
import { BetterStackClient } from "./betterstack-client.js"
import { DealbotClient } from "./dealbot-client.js"
import { SubgraphClient } from "./subgraph-client.js"
import { createRoutes } from "./routes.js"
import { createMcpServer } from "./mcp-handler.js"
import { getEnabledNetworks, getNetworkConfig, type NetworkName } from "./networks.js"
import { logBackendError, logStartup } from "./logger.js"
import { MAX_REQUEST_BYTES } from "./inputs.js"
import { initParser } from "./sql-validator.js"
import { resolveSystemContext } from "./system-context.js"

const PORT = Number(process.env.FOC_SERVER_PORT ?? 17824)
const enabledNetworks = getEnabledNetworks()
const mcpContext = resolveSystemContext()

const networkConfigs = new Map<NetworkName, import("./networks.js").NetworkConfig>()
const ponderClients = new Map<NetworkName, PonderClient>()
const contractReaders = new Map<NetworkName, ContractReader>()

for (const name of enabledNetworks) {
  const config = getNetworkConfig(name)
  networkConfigs.set(name, config)
  ponderClients.set(name, new PonderClient(config))
  contractReaders.set(name, new ContractReader(config))
}

// BetterStack ClickHouse client (optional)
let betterstack: BetterStackClient | undefined
const bsUser = process.env.BETTERSTACK_CH_USER
const bsPass = process.env.BETTERSTACK_CH_PASSWORD
if (bsUser && bsPass) {
  betterstack = new BetterStackClient(bsUser, bsPass)
}

// PDP Explorer subgraph client
const subgraph = new SubgraphClient(networkConfigs)

// REST API routes
const dealbot = new DealbotClient()
const restApp = createRoutes({ ponderClients, contractReaders, betterstack, subgraph, dealbot })

// Combined Hono app: REST + MCP
const app = new Hono()
app.onError((err, c) => {
  logBackendError("http", "request", err)
  return c.json({ error: "Request failed." }, 500)
})

// Mount REST routes
app.route("/", restApp)

// MCP endpoint (Streamable HTTP transport, stateless)
app.post("/mcp", async (c) => {
  const mcpServer = createMcpServer(ponderClients, contractReaders, betterstack, subgraph, dealbot, mcpContext)
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, maxRequestBodySize: MAX_REQUEST_BYTES })
  await mcpServer.connect(transport)
  const response = await transport.handleRequest(c.req.raw)
  return response
})

// Stateless: no session, so no server-initiated stream. Reject the client's
// standalone GET listen-stream (and DELETE) with 405 instead of opening an SSE
// stream that never closes, which hangs strict clients at startup.
app.on(["GET", "DELETE"], "/mcp", (c) =>
  c.json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null }, 405, { Allow: "POST" }),
)

await initParser()

logStartup(PORT, enabledNetworks, !!betterstack)
console.log(`foc-observer server starting on port ${PORT}`)

/** Host of a URL for logs; connection URLs can carry credentials in userinfo, path or query. */
function urlHost(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return "(unparseable URL)"
  }
}

// Caller SQL must run as a role that can only read the configured views. Refuse to
// start when the role is privileged or cannot be checked.
for (const [name, client] of ponderClients) {
  const envVar = `FOC_${name.toUpperCase()}_QUERY_DATABASE_URL`
  let check: { role: string; problems: string[] }
  try {
    check = await client.checkQueryRole()
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "2201B") {
      console.error(`${name}: refusing to start, invalid PostgreSQL regular expression in FOC_DB_SOURCE_SCHEMA_PATTERN.`)
    } else {
      console.error(`${name}: refusing to start, cannot verify the query role. Check ${envVar} and Postgres availability.`)
    }
    process.exit(1)
  }
  if (check.problems.length > 0) {
    console.error(
      `${name}: refusing to start, query role "${check.role}" failed validation (${check.problems.join("; ")}). ` +
        `Check ${envVar} and the role's grants for the configured views schema.`,
    )
    process.exit(1)
  }
  console.log(`  ${name}: query role "${check.role}" verified, rpc host ${urlHost(client.network.rpcUrl)}`)
}
console.log(`  BetterStack: ${betterstack ? "configured" : "not configured (set BETTERSTACK_CH_USER/PASSWORD)"}`)

serve({ fetch: app.fetch, port: PORT, serverOptions: { headersTimeout: 15_000, requestTimeout: 30_000 } }, (info) => {
  console.log(`foc-observer server listening on http://localhost:${info.port}`)
  console.log(`  REST API: http://localhost:${info.port}/status`)
  console.log(`  MCP endpoint: http://localhost:${info.port}/mcp`)
})
