import { afterEach, describe, expect, test, vi } from "vitest"
import { ALL_NETWORKS, getEnabledNetworks, getNetworkConfig, resolveNetworkFromEnv } from "../src/networks.js"

describe("getNetworkConfig", () => {
  test("calibnet has correct chain ID", () => {
    const config = getNetworkConfig("calibnet")
    expect(config.chainId).toBe(314159)
    expect(config.provingPeriodEpochs).toBe(240)
  })

  test("mainnet has correct chain ID", () => {
    const config = getNetworkConfig("mainnet")
    expect(config.chainId).toBe(314)
    expect(config.provingPeriodEpochs).toBe(2880)
  })

  test("overrides replace defaults", () => {
    const config = getNetworkConfig("calibnet", {
      queryDatabaseUrl: "postgres://reader@custom:1234/db",
      rpcUrl: "http://custom:5678/rpc/v1",
    })
    expect(config.queryDatabaseUrl).toBe("postgres://reader@custom:1234/db")
    expect(config.rpcUrl).toBe("http://custom:5678/rpc/v1")
  })

  test("the query database URL has no default", () => {
    vi.stubEnv("FOC_CALIBNET_QUERY_DATABASE_URL", undefined)
    expect(getNetworkConfig("calibnet").queryDatabaseUrl).toBeUndefined()
  })

  test("broader database reads require an explicit opt-in", () => {
    vi.stubEnv("FOC_DB_MODE", undefined)
    expect(getNetworkConfig("mainnet").queryDatabaseMode).toBe("strict")
    vi.stubEnv("FOC_DB_MODE", "relaxed")
    expect(getNetworkConfig("calibnet").queryDatabaseMode).toBe("relaxed")
    vi.stubEnv("FOC_DB_MODE", "shared-standby")
    expect(() => getNetworkConfig("mainnet")).toThrow(/FOC_DB_MODE must be strict or relaxed/)
  })

  test("reads the deployment's view schema, source pattern and owner override", () => {
    vi.stubEnv("FOC_DB_VIEWS_SCHEMA", "foc-observer")
    vi.stubEnv("FOC_DB_SOURCE_SCHEMA_PATTERN", "^observer_tables_v[0-9]+$")
    vi.stubEnv("FOC_DB_INDEXER_OWNER", "indexer")
    expect(getNetworkConfig("mainnet")).toMatchObject({
      queryViewsSchema: "foc-observer",
      querySourceSchemaPattern: "^observer_tables_v[0-9]+$",
      queryIndexerOwner: "indexer",
    })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  test("contract addresses are present for all networks", () => {
    for (const name of ALL_NETWORKS) {
      const config = getNetworkConfig(name)
      expect(config.contracts.pdpVerifier).toMatch(/^0x[a-fA-F0-9]{40}$/)
      expect(config.contracts.fwss).toMatch(/^0x[a-fA-F0-9]{40}$/)
      expect(config.contracts.filecoinPay).toMatch(/^0x[a-fA-F0-9]{40}$/)
      expect(config.contracts.spRegistry).toMatch(/^0x[a-fA-F0-9]{40}$/)
      expect(config.contracts.sessionKeyRegistry).toMatch(/^0x[a-fA-F0-9]{40}$/)
      expect("fwssStateView" in config.contracts).toBe(false)
    }
  })

  test("calibnet and mainnet have different addresses", () => {
    const cal = getNetworkConfig("calibnet")
    const main = getNetworkConfig("mainnet")
    expect(cal.contracts.pdpVerifier).not.toBe(main.contracts.pdpVerifier)
    expect(cal.contracts.fwss).not.toBe(main.contracts.fwss)
  })
})

describe("resolveNetworkFromEnv", () => {
  test("defaults to calibnet", () => {
    delete process.env.FOC_NETWORK
    expect(resolveNetworkFromEnv()).toBe("calibnet")
  })

  test("respects FOC_NETWORK=mainnet", () => {
    process.env.FOC_NETWORK = "mainnet"
    expect(resolveNetworkFromEnv()).toBe("mainnet")
    delete process.env.FOC_NETWORK
  })

  test("falls back to calibnet for invalid value", () => {
    process.env.FOC_NETWORK = "bogus"
    expect(resolveNetworkFromEnv()).toBe("calibnet")
    delete process.env.FOC_NETWORK
  })
})

describe("getEnabledNetworks", () => {
  afterEach(() => vi.unstubAllEnvs())

  test("serves both networks by default", () => {
    vi.stubEnv("FOC_ENABLED_NETWORKS", undefined)
    expect(getEnabledNetworks()).toEqual(["calibnet", "mainnet"])
  })

  test("reads a single enabled network from the environment", () => {
    vi.stubEnv("FOC_ENABLED_NETWORKS", "mainnet")
    expect(getEnabledNetworks()).toEqual(["mainnet"])
  })

  test("parses a comma-separated list", () => {
    expect(getEnabledNetworks("calibnet, mainnet")).toEqual(["calibnet", "mainnet"])
  })

  test.each(["", "mainnet,", "unknown", "mainnet,mainnet"])("rejects invalid configuration %j", (value) => {
    expect(() => getEnabledNetworks(value)).toThrow(/FOC_ENABLED_NETWORKS/)
  })
})
