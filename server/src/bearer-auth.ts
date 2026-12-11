import type { MiddlewareHandler } from "hono"
import { bearerAuth } from "hono/bearer-auth"
import { HTTPException } from "hono/http-exception"

export function createBearerAuth(token: string | undefined): MiddlewareHandler | undefined {
  if (token === undefined) return undefined
  if (!/^[A-Za-z0-9._~+/-]+=*$/.test(token)) {
    throw new Error("FOC_SERVER_BEARER_TOKEN must be a non-empty Bearer token when set.")
  }

  const authenticate = bearerAuth({ token, realm: "foc-observer" })
  return async (c, next) => {
    try {
      await authenticate(c, async () => {})
    } catch (error) {
      if (error instanceof HTTPException) return error.getResponse()
      throw error
    }
    await next()
  }
}
