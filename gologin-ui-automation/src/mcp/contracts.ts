import { z } from "zod";

const id = z.string().trim().min(1).max(160);
const requestId = z.string().trim().min(1).max(160);
const timeoutMs = z.number().int().min(100).max(30_000);
const target = { profileId: id, sessionId: id, runtimeGeneration: z.number().int().positive() };
const expect = z.object({ text: z.string().min(1).max(500).optional(), url: z.string().max(2000).optional() }).strict();

export const browserActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("navigate"), url: z.string().min(1).max(2000) }).strict(),
  z.object({ type: z.literal("fill"), ref: id, value: z.string().max(10_000) }).strict(),
  z.object({ type: z.literal("click"), ref: id, expect: expect.optional() }).strict(),
  z.object({ type: z.literal("select"), ref: id, value: z.string().max(1000) }).strict(),
  z.object({ type: z.literal("scroll"), deltaY: z.number().int().min(-10_000).max(10_000) }).strict(),
  z.object({ type: z.literal("keypress"), key: z.string().min(1).max(80), transport: z.enum(["dom", "trusted"]).default("trusted"), expect: expect.optional() }).strict(),
  z.object({ type: z.literal("wait"), text: z.string().min(1).max(500), timeoutMs: timeoutMs.optional() }).strict()
]);

export const profilesSchema = z.object({ filter: z.string().max(200).optional(), offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(100).default(50) }).strict();
export const sessionSchema = z.object({
  operation: z.enum(["start", "attach", "status", "release"]), profileId: id,
  sessionId: id.optional(), runtimeGeneration: z.number().int().positive().optional(), requestId: requestId.optional(),
  closeOwnedBrowser: z.boolean().default(false)
}).strict();
export const tabsSchema = z.object({ ...target, operation: z.enum(["list", "create", "close"]).default("list"), tabId: id.optional(), url: z.string().max(2000).optional(), requestId: requestId.optional() }).strict();
export const snapshotSchema = z.object({ ...target, tabId: id }).strict();
export const actionSchema = z.object({ ...target, tabId: id, requestId, snapshotId: id.optional(), action: browserActionSchema }).strict();
export const networkSchema = z.object({
  ...target, tabId: id, operation: z.enum(["start", "read", "stop"]),
  requestId: requestId.optional(), captureId: id.optional(),
  urlContains: z.string().max(500).default("checkout"),
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]).optional(),
  durationMs: z.number().int().min(1000).max(30_000).default(30_000),
  maxRequests: z.number().int().min(1).max(25).default(5)
}).strict();
export const workflowStepSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("navigate"), url: z.string().min(1).max(2000) }).strict(),
  z.object({ type: z.literal("wait"), text: z.string().min(1).max(500), timeoutMs: timeoutMs.optional() }).strict(),
  z.object({ type: z.literal("snapshot") }).strict()
]);
export const jobSchema = z.object({
  operation: z.enum(["submit", "status", "cancel"]), jobId: id.optional(), requestId: requestId.optional(),
  targets: z.array(z.object({ ...target, tabId: id }).strict()).min(1).max(16).optional(),
  steps: z.array(workflowStepSchema).min(1).max(20).optional()
}).strict();

export type BrowserAction = z.infer<typeof browserActionSchema>;
export type SessionRequest = z.infer<typeof sessionSchema>;
export type Target = z.infer<typeof snapshotSchema>;
export type WorkflowStep = z.infer<typeof workflowStepSchema>;
export type ToolOutput = Record<string, unknown>;

export class McpControlError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = "McpControlError"; }
}

export function publicUrl(value: string): string {
  try { const url = new URL(value); url.username = ""; url.password = ""; url.search = ""; url.hash = ""; return url.toString(); } catch { return "<unavailable>"; }
}
