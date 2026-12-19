import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { afterEach, describe, expect, test, vi } from "vitest"
import { callTool, callToolAndClose, configureMcp, createMcpClient } from "../src/mcp-client.js"
import { serveProxy } from "../src/mcp-proxy.js"

function callToolWithResult(result: Partial<CallToolResult>): Promise<unknown> {
  const client = new Client({ name: "test", version: "1.0.0" })
  vi.spyOn(client, "callTool").mockResolvedValue(result as CallToolResult)
  return callTool(client, "get_status")
}

describe("callTool response parsing", () => {
  test("extracts JSON from text content", async () => {
    const result = await callToolWithResult({
      content: [{ type: "text", text: '{"network":"mainnet","providers":[]}' }],
    })
    expect(result).toEqual({ network: "mainnet", providers: [] })
  })

  test("handles multiple content items, picks first text", async () => {
    const result = await callToolWithResult({
      content: [
        { type: "image", data: "", mimeType: "image/png" },
        { type: "text", text: '{"value":42}' },
        { type: "text", text: '{"value":99}' },
      ],
    })
    expect(result).toEqual({ value: 42 })
  })

  test("returns empty object for missing content", async () => {
    await expect(callToolWithResult({})).resolves.toEqual({})
    await expect(callToolWithResult({ content: [] })).resolves.toEqual({})
  })

  test("throws on error result with message", async () => {
    await expect(callToolWithResult({
      content: [{ type: "text", text: "Error: table not found" }],
      isError: true,
    })).rejects.toThrow("Error: table not found")
  })

  test("throws generic message on error without text", async () => {
    await expect(callToolWithResult({ isError: true })).rejects.toThrow("Unknown error")
    await expect(callToolWithResult({ content: [], isError: true })).rejects.toThrow("Unknown error")
  })

  test("handles nested JSON with bigint strings", async () => {
    const result = await callToolWithResult({
      content: [{ type: "text", text: '{"amount":"1000000000000000000","rate":"694444444444"}' }],
    })
    expect(result).toEqual({ amount: "1000000000000000000", rate: "694444444444" })
  })

  test("handles array results", async () => {
    const result = await callToolWithResult({
      content: [{ type: "text", text: '[{"name":"calibnet"},{"name":"mainnet"}]' }],
    })
    expect(result).toEqual([{ name: "calibnet" }, { name: "mainnet" }])
  })
})

describe("MCP connection settings", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    configureMcp(undefined, [])
    vi.unstubAllEnvs()
  })

  test("requires FOC_API_URL for createMcpClient", async () => {
    vi.stubEnv("FOC_API_URL", undefined)
    await expect(createMcpClient()).rejects.toThrow("FOC_API_URL")
  })

  test.each([
    ["CLI without FOC_API_URL", createMcpClient, undefined, "Bearer demo", 401],
    ["serve with a different path", serveProxy, "https://example.invalid/api", "Bearer demo", 403],
    ["CLI with a different origin", createMcpClient, "https://example.invalid:8443", null, 401],
    ["CLI overriding an invalid FOC_API_URL", createMcpClient, "localhost", null, 400],
    ["serve overriding an empty FOC_API_URL", serveProxy, "", null, 429],
  ] as const)("%s scopes headers and hides gateway errors", async (_, connect, base, authorization, status) => {
    vi.stubEnv("FOC_API_URL", base)
    vi.stubEnv("FOC_API_HEADERS", '{"Authorization":"Bearer demo"}')
    configureMcp("https://example.invalid/", ["X-Api-Key: demo-key"])
    const request = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("Invalid key demo-key", { status, statusText: "Rejected demo-key" }),
    )

    const result = connect()
    await expect(result).rejects.toMatchObject({ code: status, message: expect.not.stringContaining("demo-key") })
    await expect(result).rejects.toThrow(`HTTP ${status}`)
    const [url, init] = request.mock.calls[0]
    expect(String(url)).toBe("https://example.invalid/mcp")
    const headers = new Headers(init?.headers)
    expect(headers.get("authorization")).toBe(authorization)
    expect(headers.get("x-api-key")).toBe("demo-key")
    expect(headers.get("content-type")).toBe("application/json")
  })

  test("keeps custom headers on same-origin redirects and stops at a different origin", async () => {
    vi.stubEnv("FOC_API_URL", "https://example.invalid")
    vi.stubEnv("FOC_API_HEADERS", '{"Authorization":"Bearer demo"}')
    const request = vi.spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("Unexpected redirect"))
      .mockResolvedValueOnce(new Response(null, { status: 307, headers: { location: "/gateway/mcp" } }))
      .mockResolvedValueOnce(new Response("Bearer demo", { status: 308, headers: { location: "https://other.invalid/mcp" } }))

    await expect(createMcpClient()).rejects.toMatchObject({ code: 308, message: expect.not.stringContaining("Bearer demo") })
    expect(request.mock.calls.map(([url]) => String(url))).toEqual([
      "https://example.invalid/mcp", "https://example.invalid/gateway/mcp",
    ])
    for (const [, init] of request.mock.calls) {
      expect(init?.redirect).toBe("manual")
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer demo")
    }
  })

  test.each([200, 405, 502])("handles HTTP %i on tool calls with environment headers", async (status) => {
    vi.stubEnv("FOC_API_URL", "https://example.invalid")
    vi.stubEnv("FOC_API_HEADERS", '{"Authorization":"Bearer demo"}')
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
      if (init?.method === "GET") return new Response(null, { status: 405 })
      const { method, id, params } = JSON.parse(String(init?.body))
      if (method === "notifications/initialized") return new Response(null, { status: 202 })
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer demo")
      if (method === "tools/call" && status !== 200) return new Response("Bearer demo", { status })
      const result = method === "initialize"
        ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" } }
        : { content: [{ type: "text", text: '{"ok":true}' }] }
      return Response.json({ jsonrpc: "2.0", id, result })
    })

    const result = callToolAndClose("get_status")
    if (status === 200) await expect(result).resolves.toEqual({ ok: true })
    else await expect(result).rejects.toMatchObject({ code: status, message: expect.not.stringContaining("Bearer demo") })
  })
})
