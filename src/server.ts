import { randomBytes } from "node:crypto";
import "./env.js";
import { createApp } from "./app.js";
import { openDb } from "./db.js";

const port = Number(process.env.PORT || 8787);
const ownerKey = randomBytes(32).toString("base64url");
const db = openDb();
// Localhost only: the outside world comes in through cloudflared.
createApp({ db, ownerKey, ownerName: process.env.HUB_NAME }).listen(port, "127.0.0.1", (err?: Error) => {
  if (err) {
    console.error(`Could not listen on port ${port}: ${err.message}`);
    process.exit(1);
  }
  console.log(`Hub listening on http://127.0.0.1:${port}`);
  console.log(`Dashboard (this computer only): http://127.0.0.1:${port}/api/owner?key=${ownerKey}`);
  if (!db.prepare("SELECT 1 FROM projects").get()) console.log("No project yet: npm run add-project -- <name>");
});
