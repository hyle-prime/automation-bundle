import { z } from "zod";

export const GpmCreationSettingsSchema = z.object({
  os: z.enum(["windows", "macos"])
}).strict();

export type GpmCreationSettings = z.infer<typeof GpmCreationSettingsSchema>;

export const DEFAULT_GPM_CREATION_SETTINGS: GpmCreationSettings = { os: "windows" };

/** Validates renderer/job input and preserves the historical Windows default. */
export function resolveGpmCreationSettings(input?: GpmCreationSettings): GpmCreationSettings {
  return GpmCreationSettingsSchema.parse(input ?? DEFAULT_GPM_CREATION_SETTINGS);
}

export function gpmCreationOsPayload(
  apiVersion: "v1" | "v3",
  input: GpmCreationSettings,
  chooseWindowsIndex: (max: number) => number
): Record<string, unknown> {
  const settings = resolveGpmCreationSettings(input);
  if (apiVersion === "v1") {
    return { os_type: settings.os === "windows" ? 1 : 3 };
  }
  // GPMLogin 4.3 requires the exact OS name installed in the app. Its only
  // macOS name is Apple Silicon; do not fabricate an unsupported Intel name.
  if (settings.os === "macos") return { is_random_os: false, os: "MacOS M1 10.15.7" };
  const windows = ["Windows 10", "Windows 11"] as const;
  return { is_random_os: false, os: windows[chooseWindowsIndex(windows.length)] };
}
