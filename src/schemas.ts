import { z } from "zod";
import { FILE_ID } from "./fileNames.js";

export const studioPath = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .transform((p) => p.replace(/^game\./, ""))
  .refine((p) => p.length > 0 && !/[\\/]/.test(p) && !/\.(lua|luau)$/i.test(p), {
    message: "Use a Studio path such as ServerScriptService.ShopService, not a file name on disk",
  });

export const name = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9 _-]{0,39}$/, "1-40 letters, digits, spaces, _ or -");

const project = name.optional();
const fileId = z.string().regex(FILE_ID, "Not a file id");
const text = (max: number) => z.string().max(max);

export const claimBody = z.strictObject({ project, path: studioPath, note: text(500).default(""), force: z.boolean().default(false) });
export const pathBody = z.strictObject({ project, path: studioPath });
export const messageBody = z.strictObject({
  project,
  to: name.nullish(), // omitted, null or "all" = everyone
  body: text(100_000).min(1),
  kind: z.enum(["note", "question", "answer"]).default("note"), // a "request" is only ever sent by the hub itself
  file_id: fileId.optional(),
});
export const humanMessageBody = z.strictObject({
  project,
  to: name.nullish(),
  body: z.string().trim().max(4_000),
  file_id: fileId.optional(),
}).refine((m) => m.body || m.file_id, { message: "Write a message or attach a file", path: ["body"] });
export const handoffBody = z.strictObject({
  project,
  summary: text(5_000).min(1),
  changed_paths: z.array(studioPath).max(200),
  unfinished: text(5_000),
  verify_in_studio: text(5_000),
});

export const areaBody = z.strictObject({ project, path: studioPath, note: text(500).default("") });
export const accessBody = z.strictObject({ project, path: studioPath, reason: z.string().trim().min(1).max(1_000) });
const id = z.number().int().positive();
export const decideBody = z.strictObject({ project, id, approve: z.boolean() });
export const jobBody = z.strictObject({
  project,
  kind: z.enum(["help", "question", "blocked"]),
  title: z.string().trim().min(1).max(120),
  body: z.string().trim().max(4_000).default(""),
});
export const jobIdBody = z.strictObject({ project, id });
export const closeJobBody = z.strictObject({ project, id, result: z.string().trim().max(4_000).default("") });

export const proveBody = z.strictObject({ who: z.string().regex(/^[0-9a-f]{64}$/), nonce: z.string().regex(/^[\w-]{16,100}$/) });
export const standbyBody = z.strictObject({ can_host: z.boolean() });

export const uploadQuery = z.object({ project, name: z.string().min(1).max(300) });

export const projectQuery = z.object({ project });
export const whoQuery = z.object({ project, path: studioPath });
export const handoffsQuery = z.object({ project, limit: z.coerce.number().int().min(1).max(100).default(10) });
const cursor = z.coerce.number().int().min(0).optional();
/** `notes` also returns plain messages, for a session that is handed its news at each prompt (guard.ts). */
export const watchQuery = z.object({ project, after_message: cursor, after_handoff: cursor, notes: z.literal("1").optional() });
export const eventsQuery = z.object({ project, since: z.coerce.number().int().min(0).default(0) });
