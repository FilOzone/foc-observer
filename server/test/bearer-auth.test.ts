import { Hono } from "hono"
import { cors } from "hono/cors"
import { describe, expect, test } from "vitest"
import { createBearerAuth } from "../src/bearer-auth.js"

function fixture(token?: string) {
  const app = new Hono()
  app.onError((_error, c) => c.json({ error: "Request failed." }, 500))
  app.use("*", cors())
  const auth = createBearerAuth(token)
  if (auth) app.use("*", auth)
  app.post("/mcp", (c) => c.json({ ok: true }))
  app.post("/sql", (c) => c.json({ ok: true }))
  return app
}

describe("HTTP Bearer authentication", () => {
  test.each(["/mcp", "/sql"])("checks credentials before handling %s", async (path) => {
    const app = fixture("local-test-token")
    for (const headers of [{}, { Authorization: "Bearer wrong-test-token" }]) {
      const response = await app.request(path, { method: "POST", headers })
      expect(response.status).toBe(401)
      expect(response.headers.get("WWW-Authenticate")).toMatch(/^Bearer /)
    }
    const response = await app.request(path, {
      method: "POST",
      headers: { Authorization: "Bearer local-test-token" },
    })
    expect(response.status).toBe(200)
  })

  test("accepts CORS preflight for authenticated requests", async () => {
    const response = await fixture("local-test-token").request("/mcp", {
      method: "OPTIONS",
      headers: {
        Origin: "https://client.example.invalid",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization",
      },
    })
    expect(response.status).toBe(204)
    expect(response.headers.get("Access-Control-Allow-Headers")).toBe("authorization")
  })

  test("allows public requests when the token is unset", async () => {
    expect((await fixture().request("/mcp", { method: "POST" })).status).toBe(200)
  })

  test.each(["", "contains space", "trailing-newline\n"])("rejects an invalid configured token", (token) => {
    expect(() => createBearerAuth(token)).toThrow(/FOC_SERVER_BEARER_TOKEN/)
  })
})
