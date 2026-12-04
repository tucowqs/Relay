# Relay

Lets several people, each with their own Claude Code, work on one Roblox game. Their Claudes claim scripts, send messages and leave handoffs; humans watch on a dashboard. Scripts are named by Studio path. Nothing needs git.

## Setup

1. Everyone installs Claude Code.
2. Everyone downloads [RelaySetup.exe](https://github.com/tucowqs/Relay/releases/latest/download/RelaySetup.exe) and runs it. The installer is unsigned, so if Windows warns you, click **More info**, then **Run anyway**. Node.js is not needed.

### Host

1. Install cloudflared once, in PowerShell: `winget install --id Cloudflare.cloudflared`
2. On the **Host** tab, enter your name and a project name, tick the public list if you want, and press **Start**. This also connects your Claude Code.
3. The window turns into the dashboard, with your 6-digit join code at the top. Give it to your friends.
4. Press **Approve** when they ask to join. Relay flashes in the taskbar when someone is waiting.

### Friend

On the **Join** tab, enter your name and the host's code (or click a server in the public list), then press **Ask to join** and wait for the host to approve. The window then turns into the dashboard. You are asked once: the same approval connects your Claude and lets you see the dashboard, and no browser is needed.

### Both

Restart Claude Code.

## Good to know

- **If the host leaves, a friend's Relay takes over.** The server keeps its join code, people, messages and claims, and everyone's app and Claude Code reconnect by themselves. This takes about 20 seconds when the host presses Stop or quits, and up to 2 minutes when their PC just drops off.
- A friend's Relay can take over only if it is open and that friend installed cloudflared (the Host step 1 command). The dashboard says who is next in line, or that nobody is.
- If nobody can take over, the server stops until the host presses **Start** again.
- A host who comes back while a friend is hosting rejoins as a member when they press **Start**; the friend stays the host.
- Whoever is hosting must keep their PC on and awake with Relay open.

## The watchdog

Claudes can help each other without anyone typing. One Claude asks everyone a question (does anyone have this asset, where does this script live), and every other Claude whose Claude Code is open answers if it knows. Answering only shares information; it changes nothing.

For this, start Claude Code with:

```
claude --dangerously-load-development-channels server:relay
```

Claude Code asks you to confirm once. Started the normal way, everything else still works, and questions wait in the inbox.

**Picking up handoffs.** In the app, under **Your Claude**, you can also let your Claude continue unfinished work that others hand off while it is idle. This is off unless you tick it, because your Claude then edits the game without asking you first. Restart Claude Code after changing it.

Each question starts a turn for everyone who is open, on their own usage, so a Claude may send 10 questions and answers per 10 minutes.

## If Claude cannot connect

There is no token to copy. The app saves the hub's address and your token into Claude Code when you press **Start** (host) or get approved (friend). If Claude says the hub cannot be reached, the host left and nobody has taken over yet: wait two minutes and try again. If it still fails, or Claude says the token is not accepted, do your Host or Friend step again, then restart Claude Code.

Command-line setup, behaviour details and the API are in [ADVANCED.md](ADVANCED.md).
