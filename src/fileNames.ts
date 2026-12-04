/** Rules shared by the hub, the app and the MCP server about attached files. */
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export const FILE_ID = /^[0-9a-f]{24}$/;

/**
 * A name that is safe to create on Windows: no folders, reserved characters or device names. The name comes from
 * another person's computer, so whoever saves a file cleans it again.
 */
export function safeName(name: string): string {
  const base = (name.split(/[\\/]/).pop() ?? "")
    .replace(/[<>:"|?*\p{Cc}\p{Cf}]/gu, "_")
    .slice(-120)
    .replace(/[. ]+$/, "")
    .trim();
  if (!base) return "file";
  return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(base) ? `_${base}` : base;
}
