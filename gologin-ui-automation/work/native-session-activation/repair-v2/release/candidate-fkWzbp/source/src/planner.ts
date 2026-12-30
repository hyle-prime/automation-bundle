import type { AutomationConfig, ProfileConfig } from "./config/schema.js";

const DEFAULT_FIELDS = ["os", "timezone", "language", "resolution", "startUrl"] as const;
const BULK_FIELDS = ["folder", "tags", "proxy", "extensions", "bookmarks"] as const;

function stable(value: unknown): string {
  if (Array.isArray(value)) return JSON.stringify([...value].sort());
  if (value && typeof value === "object") {
    return JSON.stringify(Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))));
  }
  return JSON.stringify(value);
}

function profileSignature(profile: ProfileConfig): string {
  return stable({
    folder: profile.folder,
    tags: profile.tags,
    os: profile.os,
    proxy: profile.proxy,
    timezone: profile.timezone,
    language: profile.language,
    resolution: profile.resolution,
    startUrl: profile.startUrl,
    notes: profile.notes,
    advanced: profile.advanced
  });
}

export function buildPlan(config: AutomationConfig) {
  const groups = new Map<string, string[]>();
  for (const profile of config.profiles) {
    const signature = profileSignature(profile);
    groups.set(signature, [...(groups.get(signature) ?? []), profile.name]);
  }

  const sharedDefaults = DEFAULT_FIELDS.filter((field) => {
    const values = new Set(config.profiles.map((profile) => stable(profile[field])));
    return values.size === 1 && !values.has(undefined as never);
  });
  const advancedProfiles = config.profiles.filter((profile) =>
    Object.values(profile.advanced).some((value) => value !== undefined && (!Array.isArray(value) || value.length > 0))
  );

  return {
    profileCount: config.profiles.length,
    identicalGroups: [...groups.values()].filter((group) => group.length > 1),
    defaultFields: [...new Set([...Object.keys(config.defaults ?? {}), ...sharedDefaults])],
    bulkFields: BULK_FIELDS.filter((field) =>
      config.profiles.some((profile) => field in profile && profile[field as keyof ProfileConfig] !== undefined)
    ),
    perProfileAdvanced: advancedProfiles.map((profile) => ({
      name: profile.name,
      fields: Object.entries(profile.advanced).filter(([, value]) => value !== undefined && (!Array.isArray(value) || value.length)).map(([key]) => key)
    })),
    sequentialFallbackFields: ["notes", "userAgent", "acceptLanguage", "platform", "media devices", "canvas", "WebGL", "CPU/RAM"]
  };
}
