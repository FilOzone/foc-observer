/**
 * Offline tests for the MCP client helpers.
 * Tests response parsing, error handling, and URL resolution.
 * No live server needed, mocks the MCP Client.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { describe, expect, test, vi } from "vitest"
import { callTool, createMcpTransport } from "../src/mcp-client.js"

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

describe("FOC_API_URL resolution", () => {
  test("requires FOC_API_URL for createMcpClient", async () => {
    const orig = process.env.FOC_API_URL
    delete process.env.FOC_API_URL
    const { createMcpClient } = await import("../src/mcp-client.js")
    await expect(createMcpClient()).rejects.toThrow("FOC_API_URL")
    if (orig) process.env.FOC_API_URL = orig
  })
})

describe("FOC_API_TOKEN", () => {
  test.each([
    ["local-test-token", "Bearer local-test-token"],
    [undefined, null],
  ])("configures the HTTP transport header", async (token, authorization) => {
    vi.stubEnv("FOC_API_TOKEN", token)
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 202 }))
    const transport = createMcpTransport("https://observer.example.invalid/mcp")
    try {
      await transport.start()
      await transport.send({ jsonrpc: "2.0", id: 1, method: "tools/list" })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get("Authorization")).toBe(authorization)
    } finally {
      await transport.close()
      fetchMock.mockRestore()
      vi.unstubAllEnvs()
    }
  })

  test("reports invalid configuration without including the token", () => {
    vi.stubEnv("FOC_API_TOKEN", "local-fixture\n")
    try {
      expect(() => createMcpTransport("https://observer.example.invalid/mcp")).toThrow(
        new Error("FOC_API_TOKEN must be a non-empty Bearer token when set."),
      )
    } finally {
      vi.unstubAllEnvs()
    }
  })
})
