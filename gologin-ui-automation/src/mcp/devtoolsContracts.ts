import { z } from "zod";
import { DEVTOOLS_METHODS } from "./adapters/devtoolsSession.js";

const id = z.string().trim().min(1).max(160);
const target = { profileId: id, sessionId: id, runtimeGeneration: z.number().int().positive(), tabId: id };
const params = z.record(z.string(), z.unknown()).default({}).superRefine((value, context) => {
  try {
    if (Buffer.byteLength(JSON.stringify(value)) > 16_384) context.addIssue({ code: "custom", message: "Command parameters exceed 16 KiB." });
    const visit = (item: unknown, depth: number): void => {
      if (depth > 8) throw new Error("depth");
      if (item && typeof item === "object") for (const child of Object.values(item)) visit(child, depth + 1);
    };
    visit(value, 0);
  } catch { context.addIssue({ code: "custom", message: "Command parameters must be bounded JSON." }); }
});

export const devtoolsSchema = z.discriminatedUnion("operation", [
  z.object({ ...target, operation: z.literal("open"), requestId: id,
    durationMs: z.number().int().min(1000).max(120_000).default(60_000),
    maxEvents: z.number().int().min(1).max(500).default(200),
    maxBytes: z.number().int().min(1024).max(131_072).default(65_536) }).strict(),
  z.object({ ...target, operation: z.literal("command"), diagnosticId: id, requestId: id,
    method: z.enum(DEVTOOLS_METHODS), params }).strict(),
  z.object({ ...target, operation: z.literal("events"), diagnosticId: id,
    after: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(200).default(100) }).strict(),
  z.object({ ...target, operation: z.literal("close"), diagnosticId: id }).strict()
]);

export const evaluateSchema = z.object({ ...target, diagnosticId: id, requestId: id,
  expression: z.string().min(1).max(16_384), allowSideEffects: z.boolean().default(false),
  awaitPromise: z.boolean().default(false), timeoutMs: z.number().int().min(100).max(5000).default(2000) }).strict();
