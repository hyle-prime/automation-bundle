import { z } from "zod";
import { AdvancedSchema, ProfileSchema, type AdvancedConfig, type ProfileConfig } from "../config/schema.js";

export const GoLoginCreationSettingsSchema = z.object({
  os: ProfileSchema.shape.os,
  locale: z.enum(["english", "thai", "ip"]).optional(),
  media: z.enum(["text", "voice"]).optional(),
  rendering: z.enum(["generated", "native"]).optional(),
  advanced: AdvancedSchema.optional()
}).strict();
export type GoLoginCreationSettings = z.infer<typeof GoLoginCreationSettingsSchema>;

export const GOLOGIN_CREATION_BASELINE: AdvancedConfig = {
  timezone: "based-on-ip", language: "en-US,en", languageBasedOnIp: false,
  geolocation: "prompt", geolocationBasedOnIp: true, webrtc: "based-on-ip",
  doNotTrack: false, fontMasking: true, mediaDeviceMasking: true,
  videoInputs: 1, audioInputs: 1, audioOutputs: 1,
  webglMetadata: "mask", localStorage: true, extensionStorage: true,
  potentiallyVulnerablePlugins: false, googleServices: true, systemExtensions: false, passwordSaving: false,
  dns: "", launchArgs: [], startUrl: "https://chatgpt.com"
};

function defined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as Partial<T>;
}

function languageLayer(value: AdvancedConfig): AdvancedConfig {
  const layer = defined(value);
  const manualLanguage = layer.language ?? layer.acceptLanguage;
  if (manualLanguage !== undefined) {
    layer.language = manualLanguage;
    if (layer.languageBasedOnIp === undefined) layer.languageBasedOnIp = false;
  }
  return layer;
}

/** Generated UA, CPU, RAM, GPU, screen and render noise remain GoLogin choices. */
export function resolveGoLoginCreationProfile(
  profile: Pick<ProfileConfig, "name"> & Partial<ProfileConfig>,
  input?: GoLoginCreationSettings
): ProfileConfig {
  const settings = GoLoginCreationSettingsSchema.parse(input ?? {});
  const choices: AdvancedConfig = {};
  if (settings.locale === "thai") choices.language = "th-TH,th,en-US,en";
  if (settings.locale === "ip") choices.languageBasedOnIp = true;
  if (settings.media === "voice") choices.mediaDeviceMasking = false;
  if (settings.rendering === "native") Object.assign(choices, {
    canvas: "off", clientRects: "off", audioContext: "off", webglImage: "off", webglMetadata: "real"
  });
  const advanced: AdvancedConfig = {
    ...GOLOGIN_CREATION_BASELINE, ...choices, ...languageLayer(settings.advanced ?? {}),
    ...languageLayer({ timezone: profile.timezone, language: profile.language,
      resolution: profile.resolution, startUrl: profile.startUrl }),
    ...languageLayer(profile.advanced ?? {})
  };
  const os = profile.os ?? settings.os ?? "Windows 11";
  if (os === "Mac ARM") Object.assign(advanced, {
    timezone: "Asia/Bangkok", webrtc: "off", geolocation: "prompt",
    geolocationBasedOnIp: false, geolocationLatitude: 13.7563,
    geolocationLongitude: 100.5018, geolocationAccuracy: 10
  });
  if (advanced.webrtc === "real") throw new Error("GoLogin Create does not expose WebRTC real; select based-on-ip or off.");
  if (advanced.languageBasedOnIp) { delete advanced.language; delete advanced.acceptLanguage; }
  if (advanced.mediaDeviceMasking === false) {
    delete advanced.videoInputs; delete advanced.audioInputs; delete advanced.audioOutputs;
  }
  return ProfileSchema.parse({ ...profile, os, advanced });
}

export function goLoginCreationSummary(settings?: GoLoginCreationSettings): Array<[string, string]> {
  const profile = resolveGoLoginCreationProfile({ name: "preview" }, settings);
  const a = profile.advanced;
  return [
    ["OS", profile.os ?? "Generated"], ["Languages", a.languageBasedOnIp ? "Based on IP" : a.language ?? "Generated"],
    ["Timezone", a.timezone ?? "Generated"], ["Geolocation", a.geolocationBasedOnIp
      ? `${a.geolocation} / IP`
      : `${a.geolocation} / Manual${a.geolocationLatitude !== undefined && a.geolocationLongitude !== undefined
        ? ` (${a.geolocationLatitude}, ${a.geolocationLongitude}; ${a.geolocationAccuracy} m)` : ""}`],
    ["WebRTC", a.webrtc ?? "Generated"], ["Screen", a.resolution ?? "GoLogin generated"],
    ["CPU / RAM", `${a.cpuThreads ?? "generated"} / ${a.ramGb ?? "generated"}`],
    ["UA / Orbita", `${a.userAgent ? "Explicit UA" : "Generated UA"} / ${a.orbitaVersion ?? "selected by GoLogin"}`],
    ["Rendering", `Canvas ${a.canvas ?? "generated"}; Rects ${a.clientRects ?? "generated"}; Audio ${a.audioContext ?? "generated"}; WebGL ${a.webglImage ?? "generated"}; metadata ${a.webglMetadata}`],
    ["Media devices", a.mediaDeviceMasking ? `Masked (${a.videoInputs} / ${a.audioInputs} / ${a.audioOutputs})` : "Real devices"],
    ["Plugins", a.potentiallyVulnerablePlugins ? "On" : "Off"], ["Storage", `Local ${a.localStorage ? "on" : "off"}; extensions ${a.extensionStorage ? "on" : "off"}; IndexedDB inherited`],
    ["Saved settings", "Read back after Create"]
  ];
}
