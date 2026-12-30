import { z } from "zod";

export const gpmEnvelopeSchema = z.object({
  success: z.boolean(),
  data: z.unknown().nullable().optional(),
  message: z.string().optional().default(""),
  sender: z.string().optional().default("")
}).passthrough();

export const gpmProfileSchema = z.object({
  id: z.union([z.string().min(1), z.number()]).transform(String),
  name: z.string().min(1),
  group_id: z.union([z.string(), z.number()]).transform(String).nullable().optional(),
  raw_proxy: z.string().optional().default(""),
  note: z.string().nullable().optional().transform((value) => value ?? undefined),
  browser: z.object({ name: z.string(), version: z.string() }).passthrough().optional()
}).passthrough();

export const gpmPagedProfilesSchema = z.object({
  current_page: z.number().int().positive(),
  last_page: z.number().int().nonnegative(),
  data: z.array(gpmProfileSchema)
}).passthrough();

export const gpmV3PagedProfilesEnvelopeSchema = gpmEnvelopeSchema.extend({
  data: z.array(gpmProfileSchema),
  pagination: z.object({
    total: z.number().int().nonnegative(),
    page: z.number().int().positive(),
    page_size: z.number().int().positive(),
    total_page: z.number().int().nonnegative()
  }).passthrough()
});

export const gpmRuntimeSchema = z.object({
  profile_id: z.union([z.string(), z.number()]).transform(String),
  remote_debugging_port: z.coerce.number().int().min(1).max(65535).optional(),
  websocket_debugging_url: z.string().optional(),
  addition_info: z.record(z.string(), z.unknown()).optional()
}).passthrough();

export const gpmV3RuntimeSchema = z.object({
  profile_id: z.union([z.string().min(1), z.number()]).transform(String),
  remote_debugging_address: z.string().min(1),
  browser_location: z.string().optional(),
  driver_path: z.string().optional(),
  success: z.boolean().optional()
}).passthrough();

export type GpmProfile = z.infer<typeof gpmProfileSchema>;
export type GpmRuntime = z.infer<typeof gpmRuntimeSchema>;
