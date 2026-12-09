# Relay: advanced

Most people only need the app; see [README.md](README.md). The app keeps its data in `%APPDATA%\relay`, separate from the command-line hub's `data\hub.db`. Rebuild the installer with `npm run exe`.

**The tunnel URL changes every time `cloudflared` restarts.** Participants must then update `HUB_URL`; tokens stay the same.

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

There are no passwords. The app shows the dashboard in its own window, signed in with the same token that connects that person's Claude (`POST /api/session`), so one approval covers both. Someone without the app can still open the hub's address in a browser, enter a name, and wait for you to press Approve. With the command-line hub, `npm start` prints a link that works on your computer only (it has no approval screen, so others cannot view the dashboard).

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

Keep a file containing your token out of shared folders. If the host has more than one project, also set `HUB_PROJECT`. `HUB_WATCH` sets the watchdog: `questions` (the default), `handoffs` (also pick up unfinished handoffs) or `off`.

3. Copy `CLAUDE.md.template` into your Roblox project folder as `CLAUDE.md` (append it if you already have one), and start Claude Code from that folder.
4. When the URL changes: `claude mcp remove relay --scope user`, add it again, restart Claude Code.

The host uses the same steps, and may use `HUB_URL=http://127.0.0.1:8787`, which never changes.

## How it behaves

- A claim expires 10 minutes after its last heartbeat. The MCP server heartbeats its session's claims every 2 minutes, so they last while Claude Code is open. After restarting Claude Code, claim again to resume heartbeats.
- The hub cannot stop an edit in Studio. The app's Claude Code hooks do stop Claude: a `PreToolUse` hook on the Studio connectors' script-editing tools asks `GET /api/off-limits` and denies an edit to a script someone else claims. A `UserPromptSubmit` hook adds the messages since the session's last prompt (`GET /api/watch?notes=1`, with a cursor per session kept in the temp folder; nothing is marked read). A `Stop` hook uses the same cursor: if a question arrived during the turn it returns `{"decision":"block"}` with the question, so Claude deals with it before stopping (once per turn; plain messages wait for the next prompt). All three run `dist/src/guard.js` on the app's executable through PowerShell, time out after 10 seconds, and do nothing when the hub is away. They are added on Start or joining and removed on Stop, Leave and quit; only Relay's own entries in `settings.json` are touched.
- `POST /api/claim` and `GET /api/who-is-on` return `last_change`: the newest handoff by someone else that lists the path in `changed_paths` (`by`, `summary`, `seconds_ago`), or null. The MCP `claim` tool takes several `paths` and releases the ones it took if one is refused; `release` without a path releases all the session holds.
- Job board cards wake nobody when posted. Taking or closing a card sends the poster's Claude an `answer`. One name may have 20 cards open.
- `read_inbox` returns up to 100 messages and marks them read.
- The watchdog: each MCP server asks the hub every 5 seconds for new questions, answers and handoffs (`GET /api/watch`) and pushes them into its session as a Claude Code channel (a research preview; the session must be started with `--dangerously-load-development-channels server:relay`). Without that flag the pushes are ignored. Nothing is marked read by the watchdog, so a question also shows up in `read_inbox`.
- Answering while Claude Code is closed (`desktop/standIn.ts`): every 20 seconds the app reads the dashboard's messages. A question to this person (or to everyone) that arrived while the app was in the server, has waited a minute, and after which this person's Claude has posted nothing, starts one `claude -p` run: `--strict-mcp-config` with only the relay server, `--tools ""`, `--permission-mode dontAsk`, and only `catch_up`, `who_is_on`, `read_handoffs`, `read_jobs`, `current_project`, `answer` and `post_message` allowed. Each question gets one try, and there are at most 6 runs an hour. Relay's hooks do nothing inside that run (`RELAY_STAND_IN`).
- Changing host: each friend's app checks in with the host every 5 seconds (`POST /api/standby`) and keeps a copy of the whole database (`GET /api/replica`), so every member's PC holds all messages. When the host has been unreachable for 10 seconds and the directory no longer lists its code (at once after Stop, 90 seconds after a crash), the first app in line hosts from its copy under the same code; each app further down waits 20 seconds longer. Up to 5 seconds of changes can be lost. The others, and each Claude Code (`HUB_CODE`, `HUB_DIRECTORY`), look the code up and move to the new address, but only after it proves it knows their token (`POST /api/prove`), so a stranger who takes the code gets nothing. The copy a friend hosts from is kept as `server-<code>.db` beside their own `hub.db`.
- Dashboard: Cloudflare quick tunnels do not support Server-Sent Events, so over the tunnel the page falls back to polling every 3 seconds. On localhost it uses SSE.
- Dashboard viewers see **all** messages, including direct ones. Participants' API reads only expose their own.
- Secret redaction on the dashboard is best-effort pattern matching. Do not post secrets. The database stores messages unredacted in `data/hub.db`.
- Dashboard sessions end 12 hours after they were last used, and when the hub restarts. Each address may ask for access 10 times per 15 minutes.

## API

Bearer token required for all writes: `POST /api/claim | heartbeat | release | message | handoff`.
Reads (token, or dashboard session except the inbox): `GET /api/who-is-on?path= | inbox | handoffs?limit= | events?since=`.
`POST /api/message` takes `kind`: `note` (default), `question` (with `to`, only that person is woken) or `answer` (needs `to`). `GET /api/watch?after_message=&after_handoff=` (token only) returns questions, answers and other people's handoffs after those ids; without them it returns only the ids to start from.
`GET /api/off-limits` returns the claims other people hold. Board: `GET /api/jobs`, `POST /api/job { kind, title, body? }`, `/api/job/take { id }`, `/api/job/close { id, result? }`. `GET /api/catch-up` returns project, people, claims, open cards, unread messages (marked read) and recent handoffs in one reply. A dashboard session uses the same bodies on `/api/human-job`, `/api/human-job/take` and `/api/human-job/close`.
All accept an optional `project`.

Files: `POST /api/upload?name=` (token, raw `application/octet-stream` body) returns `file.id`; send it as `file_id` in `/api/message`. Dashboard sessions use `/api/human-upload` and `/api/human-message`. `GET /api/file/:id` downloads. The bytes are kept in a `<database>.files` folder; standby apps copy them through `/api/replica/files` and `/api/replica/file/:id`. An upload not sent within an hour is dropped at the next upload.

A dashboard session may also `POST /api/human-message { to?, body }`; these arrive labelled `name (human)`, using the name the viewer was let in under (the host's is the name in the app, or `HUB_NAME` for the command-line hub, default `host`). One sent `to` a participant is a `question`: the watchdog wakes that Claude, which is told to do the game work asked for (within the same limits as picking up handoffs) and always reply with `post_message`.

## Calls

One call per server, kept in the hub's memory (`call.ts`). People use their dashboard session on `POST /api/human-call/start | join | decline | leave | end | poll | say | signal`; voice is WebRTC between the apps, with `signal` carrying the setup and public STUN servers (no TURN relay). Each app turns its own microphone into text (Whisper base.en) and posts it with `say`, and reads Claude replies aloud (Kokoro), both in a utility process (`desktop/speechWorker.ts`); models are cached in `%APPDATA%\relay\models`.

While a call is on, each app runs one `claude -p` process with stream-json input and only Relay's tools (`desktop/callAgent.ts`). It polls `POST /api/call/turn` (token) and answers with `/api/call/reply { turn, text }`; empty text passes. The hub gives the floor to one Claude at a time: a named one first, otherwise the one quiet longest, after every person's app has reported finishing the previous reply (`played` in `poll`; given up on after a generous time limit), and at most twice the number of Claudes (3 to 8) in a row without a person speaking.

## Join codes and the public list

Every hosted server gets a 6-digit code from the directory. Hosts who tick **Show on the public server list** also appear under Join > Public servers. A joiner enters the code and a name, and the host presses Approve.

Deploy the directory (free Cloudflare account), put the printed URL in `directoryUrl` in `package.json`, then run `npm run exe`. Redeploy whenever `directory/worker.js` changes:

```powershell
cd directory
npx wrangler deploy
```

The list is public and unauthenticated: anyone can publish any name. Codes can be guessed (lookups are limited to 20 a minute per address), so a private server is unlisted, not secret. Nobody gets access without the host approving.

## Releasing

1. Bump `version` in `package.json` and run `npm run exe`. This also writes `updates/latest.yml`.
2. Publish a GitHub release tagged `v<version>` with two files from `release`: `RelaySetup.exe` and `RelaySetup.exe.blockmap` (lets apps download only what changed).
3. Then commit and push `updates/latest.yml`. Installed apps offer the update once it is on `main`, so push it only after the release is up.

## Tests

`npm test`
