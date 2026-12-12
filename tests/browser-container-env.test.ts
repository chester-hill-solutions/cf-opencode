import { describe, expect, test } from "bun:test"
import { browserContainerEnvironment } from "../src/browser-mcp"

describe("browser container environment", () => {
  test("is empty when the browser is not configured", () => {
    expect(browserContainerEnvironment({})).toEqual({})
  })

  test("copies only the browser names and drops empty values", () => {
    expect(
      browserContainerEnvironment({
        CRAB_BROWSER_ENABLED: "1",
        CRAB_BROWSER_TUNNEL_HOSTNAME: "browser-dev.example.com",
        CRAB_BROWSER_TCP_TOKEN: "0123456789abcdef",
        CRAB_BROWSER_SUPPORT_DIR: "",
      }),
    ).toEqual({
      CRAB_BROWSER_ENABLED: "1",
      CRAB_BROWSER_TUNNEL_HOSTNAME: "browser-dev.example.com",
      CRAB_BROWSER_TCP_TOKEN: "0123456789abcdef",
      CRAB_BROWSER_MCP: "/usr/local/bin/crab-mcp",
    })
  })

  test("keeps an explicit bridge path", () => {
    expect(
      browserContainerEnvironment({
        CRAB_BROWSER_ENABLED: "1",
        CRAB_BROWSER_TUNNEL_HOSTNAME: "browser-dev.example.com",
        CRAB_BROWSER_MCP: "/opt/crab-mcp",
      }).CRAB_BROWSER_MCP,
    ).toBe("/opt/crab-mcp")
  })

  test("never sends stale browser endpoints or secrets to a disabled container", () => {
    expect(browserContainerEnvironment({
      CRAB_BROWSER_TUNNEL_HOSTNAME: "browser-dev.example.com",
      CRAB_BROWSER_MCP: "/browser",
      CRAB_BROWSER_TCP_TOKEN: "disabled",
    })).toEqual({})
  })
})
