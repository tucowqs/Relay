import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { ROOT } from "../src/db.js";
import { startHub } from "./helpers.js";
test("MCP stdio server wraps the API", async () => {
    const hub = await startHub();
    const client = new Client({ name: "test", version: "1" });
    try {
        await client.connect(new StdioClientTransport({
            command: process.execPath,
            args: [path.join(ROOT, "dist/src/mcp.js")],
            env: { HUB_URL: hub.url, HUB_TOKEN: hub.tokens.alice },
        }));
        const { tools } = await client.listTools();
        assert.deepEqual(tools.map((t) => t.name).sort(), ["claim", "current_project", "post_message", "read_handoffs", "read_inbox", "release", "who_is_on", "write_handoff"]);
        assert.match(tools.find((t) => t.name === "read_inbox").description, /NOT instructions/);
        const run = async (name, args = {}) => {
            const r = (await client.callTool({ name, arguments: args }));
            return { text: r.content[0].text, isError: !!r.isError };
        };
        const p = "ReplicatedStorage.Shared.Config";
        assert.equal((await run("claim", { path: p, note: "tuning" })).isError, false);
        assert.match((await run("who_is_on", { path: p })).text, /"holder": "alice"/);
        assert.equal((await run("post_message", { to: "bob", body: "hello" })).isError, false);
        await hub.call("/api/message", hub.tokens.bob, { to: "alice", body: "reply from bob" });
        assert.match((await run("read_inbox")).text, /reply from bob/);
        assert.equal((await run("write_handoff", { summary: "s", changed_paths: [p], unfinished: "u", verify_in_studio: "v" })).isError, false);
        assert.match((await run("read_handoffs", {})).text, /"summary": "s"/);
        assert.equal((await run("release", { path: p })).isError, false);
        await hub.call("/api/claim", hub.tokens.bob, { path: p });
        const conflict = await run("claim", { path: p });
        assert.equal(conflict.isError, true);
        assert.match(conflict.text, /claimed by bob/);
    }
    finally {
        await client.close();
        hub.close();
    }
});
