import { existsSync } from "node:fs";
import path from "node:path";
import { ROOT } from "./db.js";
const file = path.join(ROOT, ".env");
if (existsSync(file))
    process.loadEnvFile(file); // real environment variables take precedence
