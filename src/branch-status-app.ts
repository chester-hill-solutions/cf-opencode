import type { McpServer } from "@modelcontextprotocol/server"
import { statusDocument } from "./branch-status-document"

const uri = "ui://aboiteau/branch-status/v1"
const mimeType = "text/html;profile=mcp-app"
const ui = {
  csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] },
  permissions: {},
  prefersBorder: true,
}

/** Visibility constrains compliant hosts. Every request still needs the original branch grant. */
export const modelOnly = { ui: { visibility: ["model"] } }
export const branchStatusView = { ui: { resourceUri: uri, visibility: ["model", "app"] } }

export function registerBranchStatusApp(server: McpServer, endpoint: URL) {
  server.server.registerCapabilities({ extensions: { "io.modelcontextprotocol/ui": { mimeTypes: [mimeType] } } })
  server.registerResource("branch-status", uri, {
    title: "Branch status",
    description: "View progress and checkpoint evidence for a delegated branch.",
    mimeType,
    _meta: { ui },
  }, async () => ({
    contents: [{ uri, mimeType, text: statusDocument(endpoint), _meta: { ui } }],
  }))
}
