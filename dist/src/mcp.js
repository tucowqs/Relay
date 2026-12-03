import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer } from "./mcpServer.js";
// stdout belongs to the MCP protocol: log to stderr only, and never the token.
const { HUB_URL, HUB_TOKEN, HUB_PROJECT } = process.env;
if (!HUB_URL || !HUB_TOKEN) {
    console.error("Set HUB_URL and HUB_TOKEN in the MCP server's env.");
    process.exit(1);
}
const { server } = createMcpServer({ url: HUB_URL, token: HUB_TOKEN, project: HUB_PROJECT });
await server.connect(new StdioServerTransport());
