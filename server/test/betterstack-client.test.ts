import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, test, vi } from "vitest"
import { BetterStackClient, parseBucket } from "../src/betterstack-client.js"

describe("parseBucket", () => {
  test("valid buckets", () => {
    expect(parseBucket("1h")).toBe(1)
    expect(parseBucket("6h")).toBe(6)
    expect(parseBucket("24h")).toBe(24)
    expect(parseBucket("7d")).toBe(168)
  })

  test("invalid bucket throws", () => {
    expect(() => parseBucket("2h")).toThrow(/Invalid bucket/)
    expect(() => parseBucket("")).toThrow(/Invalid bucket/)
    expect(() => parseBucket("30d")).toThrow(/Invalid bucket/)
  })
})

describe("BetterStackClient", () => {
  test("isConfigured returns false without credentials", () => {
    const client = new BetterStackClient("", "")
    expect(client.isConfigured()).toBe(false)
  })

  test("isConfigured returns true with credentials", () => {
    const client = new BetterStackClient("user", "pass")
    expect(client.isConfigured()).toBe(true)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  test("validateProviderId rejects non-numeric", async () => {
    const client = new BetterStackClient("user", "pass")
    await expect(client.getProviderDetail("calibnet", "abc", 72)).rejects.toThrow(/Invalid/)
  })

  test.each(["network", "provider", "daily"])("%s retrieval rates exclude storage verification", async (view) => {
    // Evaluate the generated filter before ClickHouse's projection discards checkType.
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const filter = String(init.body).match(/WHERE dt >= now\(\) - INTERVAL \d+ HOUR\s+AND ([\s\S]+?)\s+GROUP BY/)![1]
        .replaceAll(/tags\['(\w+)'\]/g, "$1")
      const db = new DatabaseSync(":memory:")
      try {
        const rows = db.prepare(`
          WITH counters(name, checkType, value, delta) AS (VALUES
            ('dataStorageStatus', 'dataStorage', 'success', 20),
            ('dataStorageStatus', 'dataStorage', 'failure.other', 1),
            ('retrievalStatus', 'dataStorage', 'success', 20),
            ('retrievalStatus', 'dataStorage', 'failure.other', 1),
            ('retrievalStatus', 'retrieval', 'success', 8),
            ('retrievalStatus', 'retrieval', 'failure.timedout', 2)
          ), sources(app, providerId) AS (VALUES ('dealbot', '1'), ('other', '2'))
          SELECT providerId AS provider_id, name, value AS status_label, delta, '2026-01-01' AS bucket
          FROM counters CROSS JOIN sources
          WHERE ${filter}
        `).all()
        return new Response(rows.map(row => JSON.stringify(row)).join("\n"))
      } finally {
        db.close()
      }
    })
    const client = new BetterStackClient("user", "pass")
    const result = view === "network" ? await client.getNetworkStats("mainnet", 72)
      : view === "provider" ? await client.getProviderDetail("mainnet", "1", 72)
      : (await client.getTimeSeries("mainnet", 72, 24))[0]
    expect(result).toMatchObject({
      totalDeals: 21, dealSuccessRate: 95.24,
      totalIpfsRetrievals: 10, ipfsRetrievalSuccessRate: 80,
    })
  })

  test("does not expose fetch failures", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("fetch reached")))
    const client = new BetterStackClient("user", "pass")
    await expect(client.getProviderDetail("calibnet", "123", 72)).rejects.toThrow("Upstream request failed.")
  })

  test("coalesces concurrent provider reads", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(new Response(""))
    vi.stubGlobal("fetch", fetchSpy)
    const client = new BetterStackClient("user", "pass")

    await Promise.all([
      client.getProviderMetrics("calibnet", 72),
      client.getProviderMetrics("calibnet", 72),
    ])

    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })
})
