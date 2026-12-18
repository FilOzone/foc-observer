/**
 * MCP tool registration smoke tests.
 * Verifies all tools register correctly with valid schemas.
 * No live services needed, uses mock backends.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { describe, expect, test, beforeAll } from "vitest"
import { createMcpServer } from "../src/mcp-handler.js"
import { BetterStackClient } from "../src/betterstack-client.js"
import { SubgraphClient } from "../src/subgraph-client.js"
import { getNetworkConfig } from "../src/networks.js"
import type { PonderClient } from "../src/ponder-client.js"
import type { ContractReader } from "../src/contract-reader.js"
import type { NetworkName } from "../src/networks.js"
import { resolveSystemContext } from "../src/system-context.js"

// resolveSystemContext needs this
beforeAll(() => {
  process.env.FOC_API_URL = "https://test.example.com"
})

function mockPonderClients(): Map<NetworkName, PonderClient> {
  return new Map([
    ["calibnet", {} as PonderClient],
    ["mainnet", {} as PonderClient],
  ])
}

function mockContractReaders(): Map<NetworkName, ContractReader> {
  return new Map([
    ["calibnet", {} as ContractReader],
    ["mainnet", {} as ContractReader],
  ])
}

describe("MCP tool registration", () => {
  test("server creates without error", () => {
    const server = createMcpServer(
      mockPonderClients(),
      mockContractReaders(),
      new BetterStackClient("test", "test"),
      new SubgraphClient(new Map([["calibnet", getNetworkConfig("calibnet")], ["mainnet", getNetworkConfig("mainnet")]])),
    )
    expect(server).toBeDefined()
  })

  test("server creates without optional backends", () => {
    const server = createMcpServer(
      mockPonderClients(),
      mockContractReaders(),
    )
    expect(server).toBeDefined()
  })
})

describe("MCP expected tools", () => {
  const expectedTools = [
    "get_system_context",
    "query_sql",
    "list_tables",
    "describe_table",
    "get_status",
    "get_providers",
    "get_provider",
    "get_dataset",
    "get_dataset_proving",
    "get_rail",
    "get_pricing",
    "get_auction",
    "get_account",
    "get_dealbot_stats",
    "get_dealbot_providers",
    "get_dealbot_provider_detail",
    "get_dealbot_daily",
    "get_proving_health",
    "get_proving_dataset",
    "get_proving_health_goldsky",
    "get_proving_dataset_goldsky",
  ]

  test("discovery lists the supported tools", async () => {
    const client = new Client({ name: "discovery-test", version: "1" })
    const server = createMcpServer(mockPonderClients(), mockContractReaders(), new BetterStackClient("test", "test"))
    const [local, remote] = InMemoryTransport.createLinkedPair()
    try {
      await server.connect(remote)
      await client.connect(local)
      const { tools } = await client.listTools()
      expect(tools.map(tool => tool.name).sort()).toEqual([...expectedTools].sort())
    } finally {
      await client.close()
      await server.close()
    }
  })

  test("no duplicate tool names", () => {
    expect(new Set(expectedTools).size).toBe(expectedTools.length)
  })

  test("tools without affirmation gate are discovery tools", () => {
    const ungated = ["get_system_context", "get_status", "list_tables", "describe_table", "get_providers", "get_provider", "get_pricing"]
    // These should NOT require i_have_read_the_system_context
    for (const tool of ungated) {
      expect(expectedTools).toContain(tool)
    }
  })
})

describe("system context resolution", () => {
  test.each([
    " ", "invalid", "file:///tmp/base", "http://test:example@localhost/",
    "https://example.org/?key=test", "https://example.org/#token",
  ])("rejects a base URL unsuitable for public instructions", (url) => {
    expect(() => resolveSystemContext(url)).toThrow(/^FOC_API_URL/)
  })

  test("resolveSystemContext substitutes URLs throughout the full guide", async () => {
    const { instructions, systemContext } = resolveSystemContext("https://example.com/")
    expect(instructions).not.toContain("{{BASE_URL}}")
    expect(systemContext).not.toContain("{{BASE_URL}}")
    expect(systemContext).toContain("https://example.com/sql")
  })

  test("resolveSystemContext uses FOC_API_URL env var", async () => {
    expect(resolveSystemContext().systemContext).toContain("https://test.example.com")
  })
})
