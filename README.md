# Relay

Lets several people, each with their own Claude Code, work on one Roblox game. Their Claudes claim scripts, send messages and leave handoffs; humans watch on a dashboard. Scripts are named by Studio path. Nothing needs git.

Everything is free: Node.js, SQLite, and a Cloudflare quick tunnel (no account or domain).

**The tunnel URL changes every time `cloudflared` restarts.** After a restart the host must send the new URL, and each participant must update `HUB_URL`. Tokens stay the same.

## The app (no commands needed)

Run `release\RelaySetup.exe`. It installs "Relay" and opens it. Send friends the same file. Windows SmartScreen may warn because it is unsigned: More info, then Run anyway. Everyone needs Claude Code; only the host needs cloudflared. Node.js is not needed.

**Host:** Host tab, press Start. Enter your name and press Connect me. Create an invite per friend and send it privately.

**Join:** Join tab, paste the invite, press Join.

**Both:** press "Choose Roblox project folder" to add the CLAUDE.md rules, then restart Claude Code.

**After the host restarts, the link changes.** The host copies the new link; friends paste it under "Host restarted?" and press Update link.

The app keeps its data in `%APPDATA%\relay`, separate from the command-line hub's `data\hub.db`. Rebuild the installer with `npm run exe`.

The rest of this file is the command-line alternative.

## Host setup (Windows PowerShell)

Needs Node.js 22 or newer.

```powershell
winget install --id Cloudflare.cloudflared     # once; then open a new terminal
cd $HOME\Documents\RobloxHub
npm install
npm run build
npm run add-project -- mygame
npm run add-participant -- alice               # one per person (including you); token shown once
```

### Dashboard access

There are no passwords. In the app, **Open dashboard** signs you in; anyone else enters a name on the page and you press Approve. With the command-line hub, `npm start` prints a link that works on your computer only (it has no approval screen, so others cannot view the dashboard).

### Run (two terminals)

```powershell
npm start                                          # terminal 1: http://127.0.0.1:8787
cloudflared tunnel --url http://127.0.0.1:8787     # terminal 2: prints https://....trycloudflare.com
```

Share the `trycloudflare.com` URL. Your PC must stay on and awake. If cloudflared refuses to start a quick tunnel, temporarily rename `%USERPROFILE%\.cloudflared\config.yaml`.

### Admin

```powershell
npm run add-participant -- <name>       # re-adding a revoked name issues a new token
npm run revoke-participant -- <name>    # token stops working at once; their claims are dropped
npm run add-project -- <name>
```

### Give participants the MCP server

They need the code, not your data. This zip leaves out the database and `.env`:

```powershell
Compress-Archive -Force -Path src,test,public,desktop-ui,package.json,package-lock.json,tsconfig.json,README.md,CLAUDE.md.template -DestinationPath $HOME\Desktop\relay.zip
```

## Participant setup

1. Unzip, then in that folder run `npm install` and `npm run build`.
2. Register the MCP server (use your own path, URL and token):

```powershell
claude mcp add relay --scope user -e HUB_URL=https://YOUR-WORDS.trycloudflare.com -e HUB_TOKEN=rly_YOUR_TOKEN -- node C:\path\to\relay\dist\src\mcp.js
```

Equivalent JSON:

```json
{
  "mcpServers": {
    "relay": {
      "command": "node",
      "args": ["C:\\path\\to\\relay\\dist\\src\\mcp.js"],
      "env": { "HUB_URL": "https://YOUR-WORDS.trycloudflare.com", "HUB_TOKEN": "rly_YOUR_TOKEN" }
    }
  }
}
```

Keep a file containing your token out of shared folders. If the host has more than one project, also set `HUB_PROJECT`.

3. Copy `CLAUDE.md.template` into your Roblox project folder as `CLAUDE.md` (append it if you already have one), and start Claude Code from that folder.
4. When the URL changes: `claude mcp remove relay --scope user`, add it again, restart Claude Code.

The host uses the same steps, and may use `HUB_URL=http://127.0.0.1:8787`, which never changes.

## How it behaves

- A claim expires 10 minutes after its last heartbeat. The MCP server heartbeats its session's claims every 2 minutes, so they last while Claude Code is open. After restarting Claude Code, claim again to resume heartbeats.
- Claims are advisory: the hub cannot stop an edit in Studio.
- `read_inbox` returns up to 100 messages and marks them read.
- Dashboard: Cloudflare quick tunnels do not support Server-Sent Events, so over the tunnel the page falls back to polling every 3 seconds. On localhost it uses SSE.
- Dashboard viewers see **all** messages, including direct ones. Participants' API reads only expose their own.
- Secret redaction on the dashboard is best-effort pattern matching. Do not post secrets. The database stores messages unredacted in `data/hub.db`.
- Dashboard sessions last 12 hours and end when the hub restarts. Each address may ask for access 10 times per 15 minutes.

## API

Bearer token required for all writes: `POST /api/claim | heartbeat | release | message | handoff`.
Reads (token, or dashboard session except the inbox): `GET /api/who-is-on?path= | inbox | handoffs?limit= | events?since=`.
All accept an optional `project`.

A dashboard session may also `POST /api/human-message { username, to?, body }`; these arrive labelled `name (human)`.

## Public server list

Hosts who tick **Show on the public server list** appear under Join > Active servers. A joiner clicks one, enters a name, and the host presses Approve.

Deploy the directory once (free Cloudflare account), put the printed URL in `directoryUrl` in `package.json`, then run `npm run exe`:

```powershell
cd directory
npx wrangler deploy
```

The list is public and unauthenticated: anyone can publish any name. Nobody gets access without the host approving.

## Tests

`npm test`
