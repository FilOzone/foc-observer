import { describe, expect, test } from "vitest"
import { parseApiHeaders } from "../src/api-headers.js"

describe("API headers", () => {
  test("sends no extra headers by default", () => {
    expect([...parseApiHeaders(undefined, [])]).toEqual([])
  })

  test("merges environment headers with flags, taking the last value regardless of case", () => {
    const headers = parseApiHeaders('{"Authorization":"Bearer env","X-Client":"cli"}', [
      "authorization: Bearer first",
      "X-Api-Key: key:with:colons",
      "AUTHORIZATION: Bearer last",
    ])
    expect(Object.fromEntries(headers)).toEqual({
      authorization: "Bearer last",
      "x-client": "cli",
      "x-api-key": "key:with:colons",
    })
  })

  test.each<[string, string | undefined, string[]]>([
    ["invalid JSON", "secret", []],
    ["non-object JSON", '["secret"]', []],
    ["non-string value", '{"X-Key":["secret"]}', []],
    ["embedded newline", '{"X-Key":"secret\\r\\nX-Other: value"}', []],
    ["missing colon", undefined, ["secret"]],
    ["invalid header name", undefined, ["Bad Name: secret"]],
    ["reserved session header", undefined, ["Mcp-Session-Id: secret"]],
  ])("rejects %s without disclosing credentials", (_, env, flags) => {
    expect(() => parseApiHeaders(env, flags)).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining("secret") }),
    )
  })
})
