import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { savedConnection } from "./saved.js";
import { createMcpServer, WATCH_MODES, type WatchMode } from "./mcpServer.js";

// stdout belongs to the MCP protocol: log to stderr only, and never the token.
const { HUB_URL, HUB_TOKEN, HUB_PROJECT, HUB_WATCH, HUB_CODE, HUB_DIRECTORY } = process.env;
if (!HUB_URL || !HUB_TOKEN) {
  console.error("Set HUB_URL and HUB_TOKEN in the MCP server's env.");
  process.exit(1);
}
const watch = WATCH_MODES.find((mode) => mode === HUB_WATCH) as WatchMode | undefined;
// With the server's join code, this session follows the server when someone else takes over hosting.
const follow = HUB_CODE && HUB_DIRECTORY ? { code: HUB_CODE, directory: HUB_DIRECTORY } : undefined;
// Only a connection the app registered (it runs this on its own executable) is replaced by what the app saves later.
const saved = process.env.ELECTRON_RUN_AS_NODE ? () => savedConnection() : undefined;
const { server } = createMcpServer({ url: HUB_URL, token: HUB_TOKEN, project: HUB_PROJECT, watch, follow, saved });
await server.connect(new StdioServerTransport());
