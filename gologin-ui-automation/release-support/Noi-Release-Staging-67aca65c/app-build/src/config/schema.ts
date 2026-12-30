import { z } from "zod";

const optionalText = z.string().trim().min(1).optional();
const optionalResolution = z.string()
  .trim()
  .regex(/^\d{3,5}x\d{3,5}$/i, "Resolution must use WIDTHxHEIGHT, for example 1920x1080")
  .optional();
const optionalTimezone = z.string()
  .trim()
  .min(1)
  .refine((value) => {
    if (/^(auto|proxy|based-on-ip)$/i.test(value)) return true;
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: value }).format();
      return true;
    } catch {
      return false;
    }
  }, "Timezone must be an IANA name such as Asia/Bangkok, or auto/proxy/based-on-ip")
  .optional();

export const ProxySchema = z.object({
  type: z.enum(["http", "https", "socks4", "socks5"]).default("http"),
  host: z.string().trim().min(1),
  port: z.coerce.number().int().min(1).max(65535),
  username: optionalText,
  password: optionalText,
  changeIpUrl: z.string().url().optional()
}).strict();

export const AdvancedSchema = z.object({
  userAgent: optionalText,
  resolution: optionalResolution,
  language: optionalText,
  acceptLanguage: optionalText,
  platform: optionalText,
  videoInputs: z.coerce.number().int().min(0).max(20).optional(),
  audioInputs: z.coerce.number().int().min(0).max(20).optional(),
  audioOutputs: z.coerce.number().int().min(0).max(20).optional(),
  startUrl: z.string().url().optional(),
  launchArgs: z.array(z.string().trim().min(1)).optional(),
  dns: z.string().trim().optional(),
  timezone: optionalTimezone,
  webrtc: z.enum(["proxy", "based-on-ip", "off", "real"]).optional(),
  geolocation: z.enum(["prompt", "allow", "block"]).optional(),
  geolocationLatitude: z.number().finite().min(-90).max(90).optional(),
  geolocationLongitude: z.number().finite().min(-180).max(180).optional(),
  geolocationAccuracy: z.number().finite().min(0).optional(),
  canvas: z.enum(["noise", "off", "block"]).optional(),
  clientRects: z.enum(["noise", "off"]).optional(),
  audioContext: z.enum(["noise", "off"]).optional(),
  webglImage: z.enum(["noise", "off"]).optional(),
  webglMetadata: z.enum(["mask", "real"]).optional(),
  cpuThreads: z.coerce.number().int().min(1).max(64).optional(),
  ramGb: z.coerce.number().int().min(1).max(128).optional(),
  doNotTrack: z.boolean().optional(),
  fontMasking: z.boolean().optional(),
  mediaDeviceMasking: z.boolean().optional(),
  localStorage: z.boolean().optional(),
  indexedDb: z.boolean().optional(),
  extensionStorage: z.boolean().optional(),
  potentiallyVulnerablePlugins: z.boolean().optional(),
  googleServices: z.boolean().optional(),
  bookmarkSaving: z.boolean().optional(),
  historySaving: z.boolean().optional(),
  passwordSaving: z.boolean().optional(),
  systemExtensions: z.boolean().optional(),
  geolocationBasedOnIp: z.boolean().optional(),
  languageBasedOnIp: z.boolean().optional(),
  orbitaVersion: optionalText,
  webglVendor: optionalText,
  webglRenderer: optionalText
}).strict();

export const ProfileSchema = z.object({
  id: optionalText,
  name: z.string().trim().min(1),
  folder: optionalText,
  tags: z.array(z.string().trim().min(1)).default([]),
  os: z.enum(["Windows", "Windows 10", "Windows 11", "Mac Intel", "Mac ARM", "Linux", "Android"]).optional(),
  proxy: ProxySchema.optional(),
  timezone: optionalTimezone,
  language: optionalText,
  resolution: optionalResolution,
  startUrl: z.string().url().optional(),
  notes: optionalText,
  advanced: AdvancedSchema.default({})
}).strict();

export const DefaultsSchema = z.object({
  os: z.enum(["Windows", "Windows 10", "Windows 11", "Mac Intel", "Mac ARM", "Linux", "Android"]).optional(),
  userAgentMode: optionalText,
  timezone: optionalTimezone,
  language: optionalText,
  resolution: optionalResolution,
  minResolution: optionalResolution,
  maxResolution: optionalResolution,
  webrtc: optionalText,
  dns: optionalText,
  startUrl: z.string().url().optional(),
  extensions: z.array(z.string().trim().min(1)).optional(),
  bookmarks: z.array(z.string().trim().min(1)).optional(),
  launchArgs: z.array(z.string().trim().min(1)).optional()
}).strict();

export const AutomationConfigSchema = z.object({
  dryRun: z.boolean().default(true),
  stopOnError: z.boolean().default(false),
  batchSize: z.union([z.literal("auto"), z.coerce.number().int().min(1)]).default("auto"),
  timeoutMs: z.coerce.number().int().min(1000).max(120000).default(15000),
  defaults: DefaultsSchema.optional(),
  profiles: z.array(ProfileSchema).default([])
}).strict().superRefine((config, context) => {
  const seen = new Map<string, number>();
  for (const [index, profile] of config.profiles.entries()) {
    const key = profile.name.toLocaleLowerCase();
    const previous = seen.get(key);
    if (previous !== undefined) {
      context.addIssue({
        code: "custom",
        path: ["profiles", index, "name"],
        message: `Duplicate profile name (case-insensitive match with profile ${previous + 1}).`
      });
    } else {
      seen.set(key, index);
    }
  }
});

export const BulkConfigSchema = z.object({
  dryRun: z.boolean().default(true),
  stopOnError: z.boolean().default(false),
  timeoutMs: z.coerce.number().int().min(1000).max(120000).default(15000),
  profiles: z.array(z.string().trim().min(1)).min(1),
  actions: z.object({
    folder: optionalText,
    addTags: z.array(z.string().trim().min(1)).optional(),
    removeTags: z.array(z.string().trim().min(1)).optional(),
    proxy: ProxySchema.optional(),
    addExtensions: z.array(z.string().trim().min(1)).optional(),
    removeExtensions: z.array(z.string().trim().min(1)).optional(),
    bookmarks: z.array(z.string().trim().min(1)).optional(),
    clone: z.coerce.number().int().min(1).max(100).optional(),
    updateFingerprint: z.boolean().optional()
  }).strict()
}).strict().superRefine((config, context) => {
  const seen = new Set<string>();
  for (const [index, profile] of config.profiles.entries()) {
    const key = profile.toLocaleLowerCase();
    if (seen.has(key)) {
      context.addIssue({
        code: "custom",
        path: ["profiles", index],
        message: "Duplicate bulk target (case-insensitive)."
      });
    }
    seen.add(key);
  }
});

export type AutomationConfig = z.infer<typeof AutomationConfigSchema>;
export type BulkConfig = z.infer<typeof BulkConfigSchema>;
export type Defaults = z.infer<typeof DefaultsSchema>;
export type ProfileConfig = z.infer<typeof ProfileSchema>;
export type AdvancedConfig = z.infer<typeof AdvancedSchema>;
