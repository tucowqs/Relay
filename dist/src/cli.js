import "./env.js";
import { z, ZodError } from "zod";
import { openDb } from "./db.js";
import { addParticipant, addProject, revokeParticipant } from "./participants.js";
import { name as nameSchema } from "./schemas.js";
const command = z.enum(["add-participant", "revoke-participant", "add-project"]);
try {
    const [cmd, ...rest] = process.argv.slice(2);
    const action = command.parse(cmd);
    const name = nameSchema.parse(rest.join(" "));
    const db = openDb();
    if (action === "add-participant") {
        const token = addParticipant(db, name);
        console.log(`Added "${name}". Token (shown once, send it privately):\n\n  ${token}\n`);
    }
    else if (action === "revoke-participant") {
        revokeParticipant(db, name);
        console.log(`Revoked "${name}". Their token no longer works.`);
    }
    else {
        addProject(db, name);
        console.log(`Added project "${name}".`);
    }
    db.close();
}
catch (e) {
    const message = e instanceof ZodError ? e.issues[0]?.message : e instanceof Error ? e.message : "Failed";
    console.error(`${message}\nUsage: npm run <add-participant|revoke-participant|add-project> -- <name>`);
    process.exit(1);
}
