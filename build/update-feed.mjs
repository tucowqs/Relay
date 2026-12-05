// Writes updates/latest.yml, which installed apps read to find updates. It lives in the repository so that a release
// holds only the installer, and points at that installer.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const { version } = JSON.parse(readFileSync("package.json", "utf8"));
const built = readFileSync("release/latest.yml", "utf8");
if (!built.startsWith(`version: ${version}
`)) throw new Error("release/latest.yml is not from this build");
const installer = `https://github.com/tucowqs/Relay/releases/download/v${version}/RelaySetup.exe`;
mkdirSync("updates", { recursive: true });
writeFileSync("updates/latest.yml", built.replace(/(url|path): RelaySetup.exe/g, `$1: ${installer}`));
