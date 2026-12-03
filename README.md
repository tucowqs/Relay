# Relay

Lets several people, each with their own Claude Code, work on one Roblox game. Their Claudes claim scripts, send messages and leave handoffs; humans watch on a dashboard. Scripts are named by Studio path. Nothing needs git.

## Setup

1. Everyone installs Claude Code.
2. Everyone downloads [RelaySetup.exe](https://github.com/tucowqs/Relay/releases/latest/download/RelaySetup.exe) and runs it. The installer is unsigned, so if Windows warns you, click **More info**, then **Run anyway**. Node.js is not needed.

### Host

1. Install cloudflared once, in PowerShell: `winget install --id Cloudflare.cloudflared`
2. On the **Host** tab, enter your name and a project name, tick the public list if you want, and press **Start**. This also connects your Claude Code.
3. Press **Open dashboard** to see your 6-digit join code. Give it to your friends.
4. Press **Approve** when they ask to join.

### Friend

On the **Join** tab, enter your name and the host's code (or click a server in the public list), then press **Ask to join** and wait for the host to approve.

### Both

Restart Claude Code.

## Good to know

- The host's PC must stay on and awake with Relay open.
- If the host restarts, friends ask to join again with the code. The host's code stays the same unless someone else has taken it.

## If Claude cannot connect

There is no token to copy. The app saves the hub's address and your token into Claude Code when you press **Start** (host) or get approved (friend). If Claude says the token is not accepted or the hub cannot be reached, the host restarted: do your Host or Friend step again, then restart Claude Code.

Command-line setup, behaviour details and the API are in [ADVANCED.md](ADVANCED.md).
