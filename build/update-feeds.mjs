// Writes the two update files a release needs.
// stable.yml carries the real version and is what installed apps read from 1.0.0 on.
// latest.yml is read only by installs of the development builds (1.1.0 to 1.8.0), which accept nothing but a higher
// number, so it always says 1.9.0 while pointing at the same installer.
import { readFileSync, writeFileSync } from "node:fs";

const built = readFileSync("release/latest.yml", "utf8");
const { version } = JSON.parse(readFileSync("package.json", "utf8"));
if (!built.startsWith(`version: ${version}\n`)) throw new Error("release/latest.yml is not from this build");
writeFileSync("release/stable.yml", built);
writeFileSync("release/latest.yml", built.replace(`version: ${version}\n`, "version: 1.9.0\n"));
