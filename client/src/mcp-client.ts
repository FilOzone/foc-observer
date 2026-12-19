/**
 * MCP client that connects to the remote foc-observer server.
 * Used by both the CLI (for direct tool calls) and the serve command
 * (for proxying stdio MCP to remote HTTP MCP).
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { parseApiHeaders } from "./api-headers.js"
import { VERSION } from "./version.js"

let configuredApiUrl: string | undefined
let headerFlags: string[] = []

export function configureMcp(apiUrl: string | undefined, headers: string[]): void {
  configuredApiUrl = apiUrl
  headerFlags = headers
}

async function fetchThroughGateway(url: URL | string, init?: RequestInit): Promise<Response> {
  const response = await fetch(url, { ...init, redirect: "manual" })
  if (response.ok) return response

  // The SDK can include the body or status text in errors. Both can echo credentials.
  await response.body?.cancel().catch(() => {})
  const { status, headers } = response
  const statusText = `HTTP ${status}`
  return new Response(status >= 400 ? statusText : null, { status, statusText, headers })
}

export async function createMcpClient(mcpUrl?: string, name = "foc-observer-cli"): Promise<Client> {
  const envUrl = process.env.FOC_API_URL
  const apiUrl = configuredApiUrl ?? envUrl
  const url = mcpUrl ?? (apiUrl && `${apiUrl.replace(/\/$/, "")}/mcp`)
  if (!url) throw new Error("FOC_API_URL environment variable or --api-url is required")

  const endpoint = new URL(url)
  const useEnvHeaders = envUrl === undefined || URL.parse(envUrl)?.origin === endpoint.origin
  const headers = parseApiHeaders(useEnvHeaders ? process.env.FOC_API_HEADERS : undefined, headerFlags)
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
