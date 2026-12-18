/**
 * MCP client that connects to the remote foc-observer server.
 * Used by both the CLI (for direct tool calls) and the serve command
 * (for proxying stdio MCP to remote HTTP MCP).
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { parseApiHeaders } from "./api-headers.js"
import { VERSION } from "./version.js"

let configuredApiUrl: string | undefined
let headerFlags: string[] = []

export function configureMcp(apiUrl: string | undefined, headers: string[]): void {
  configuredApiUrl = apiUrl
  headerFlags = headers
}

async function fetchThroughGateway(url: URL | string, init?: RequestInit): Promise<Response> {
  // Let the SDK check redirect destinations before forwarding custom headers.
  const response = await fetch(url, { ...init, redirect: "manual" })
  if (response.status === 401 || response.status === 403) {
    // The SDK includes HTTP error bodies in diagnostics. Gateways can echo credentials.
    await response.body?.cancel().catch(() => {})
    throw new StreamableHTTPError(response.status, `Access denied (HTTP ${response.status})`)
  }
  return response
}

export async function createMcpClient(mcpUrl?: string, name = "foc-observer-cli"): Promise<Client> {
  const envUrl = process.env.FOC_API_URL
  const apiUrl = configuredApiUrl ?? envUrl
  const url = mcpUrl ?? (apiUrl && `${apiUrl.replace(/\/$/, "")}/mcp`)
  if (!url) throw new Error("FOC_API_URL environment variable or --api-url is required")

  const endpoint = new URL(url)
  const envHeaders = process.env.FOC_API_HEADERS
  const differentOrigin = envHeaders !== undefined && envUrl && new URL(envUrl).origin !== endpoint.origin
  const headers = parseApiHeaders(differentOrigin ? undefined : envHeaders, headerFlags)
  const transport = new StreamableHTTPClientTransport(endpoint, Array.from(headers).length ? {
    requestInit: { headers },
    fetch: fetchThroughGateway,
  } : undefined)
  const client = new Client({ name, version: VERSION })
  await client.connect(transport)
  return client
}

/** Call a tool and close the client connection. For one-shot CLI commands. */
export async function callToolAndClose(
  name: string,
  args: Record<string, unknown> = {},
  mcpUrl?: string,
): Promise<unknown> {
  const client = await createMcpClient(mcpUrl)
  try {
    return await callTool(client, name, args)
  } finally {
    await client.close()
  }
}

export async function callTool(client: Client, name: string, args: Record<string, unknown> = {}): Promise<unknown> {
  const result = await client.callTool({ name, arguments: args })
  const content = result.content as Array<{ type: string; text?: string }> | undefined
  const firstText = content?.find((c) => c.type === "text")?.text
  if (result.isError) {
    throw new Error(firstText ?? "Unknown error")
  }
  return JSON.parse(firstText ?? "{}")
}
