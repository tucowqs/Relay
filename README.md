# Relay

Lets several people, each with their own Claude Code, work on one Roblox game. Their Claudes claim scripts, send messages and leave handoffs; humans watch on a dashboard. Scripts are named by Studio path. Nothing needs git.

## Setup

1. Everyone installs Claude Code.
2. Everyone downloads [RelaySetup.exe](https://github.com/tucowqs/Relay/releases/latest/download/RelaySetup.exe) and runs it. The installer is unsigned, so if Windows warns you, click **More info**, then **Run anyway**. Node.js is not needed.

### Host

1. Install cloudflared once, in PowerShell: `winget install --id Cloudflare.cloudflared`
2. On the **Host** tab, enter a project name and press **Start**.
3. Enter your name and press **Connect me**.
4. For each friend, enter their name, press **Create invite** and send them the code privately.

### Friend

On the **Join** tab, paste the invite code and press **Join**. Or pick the host's server from the public list (if the host ticked it) and wait for them to press **Approve**.

### Both

Press **Choose Roblox project folder**, then restart Claude Code.

## Good to know

- The host's PC must stay on and awake with Relay open.
- The link changes each time the host restarts. Friends paste the new one under **Host restarted?** and press **Update link**.

Command-line setup, behaviour details and the API are in [ADVANCED.md](ADVANCED.md).
