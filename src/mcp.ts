import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer, WATCH_MODES, type WatchMode } from "./mcpServer.js";

// stdout belongs to the MCP protocol: log to stderr only, and never the token.
const { HUB_URL, HUB_TOKEN, HUB_PROJECT, HUB_WATCH } = process.env;
if (!HUB_URL || !HUB_TOKEN) {
  console.error("Set HUB_URL and HUB_TOKEN in the MCP server's env.");
  process.exit(1);
}
const watch = WATCH_MODES.find((mode) => mode === HUB_WATCH) as WatchMode | undefined;
const { server } = createMcpServer({ url: HUB_URL, token: HUB_TOKEN, project: HUB_PROJECT, watch });
await server.connect(new StdioServerTransport());
