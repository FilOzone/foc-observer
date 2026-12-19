import { validateHeaderName, validateHeaderValue } from "node:http"

const transportHeaders = new Set([
  "host", "connection", "content-length", "transfer-encoding", "content-type", "accept",
  "mcp-session-id", "mcp-protocol-version", "last-event-id",
])

export function parseApiHeaders(env: string | undefined, flags: string[]): Headers {
  const headers = new Headers()

  function setHeader(name: string, value: unknown, source: string): void {
    if (typeof value !== "string") throw new Error(`${source} requires string header values`)
    if (transportHeaders.has(name.toLowerCase())) {
      throw new Error(`${source} cannot override a transport header`)
    }
    try {
      validateHeaderName(name)
      validateHeaderValue(name, value)
      headers.set(name, value)
    } catch {
      // Native error messages can include credentials.
      throw new Error(`Invalid HTTP header in ${source}`)
    }
  }

  if (env !== undefined) {
    let parsed: unknown
    try {
      parsed = JSON.parse(env)
    } catch {
      throw new Error("FOC_API_HEADERS must be a JSON object")
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("FOC_API_HEADERS must be a JSON object")
    }
    for (const [name, value] of Object.entries(parsed)) setHeader(name, value, "FOC_API_HEADERS")
  }

  for (const flag of flags) {
    const colon = flag.indexOf(":")
    if (colon < 1) throw new Error("Expected --header 'Name: value'")
    setHeader(flag.slice(0, colon), flag.slice(colon + 1), "--header")
  }
  return headers
}
