import { withoutLegacyNoiProxy, type RuntimeSettings } from "../../../core/types.js";

type Section = "gpm" | "novProxy" | "cliproxy";
type Keys = "novKey" | "cliKey";
type Edit = { apply: (s: RuntimeSettings) => RuntimeSettings } | { input: string };
export type SettingsDraft = ReadonlyMap<string, Edit>;

export function editSetting<K extends keyof RuntimeSettings>(draft: SettingsDraft, key: K, value: RuntimeSettings[K]) {
  return new Map(draft).set(key, { apply: s => ({ ...s, [key]: value }) });
}

export function editSection<K extends Section>(draft: SettingsDraft, key: K, patch: Partial<RuntimeSettings[K]>) {
  const next = new Map(draft);
  for (const [field, value] of Object.entries(patch)) {
    next.set(key + "." + field, { apply: s => ({ ...s, [key]: { ...s[key], [field]: value } }) });
  }
  return next;
}

export function editKey(draft: SettingsDraft, key: Keys, input: string) {
  return new Map(draft).set(key, { input });
}

export function readDraft(stored: RuntimeSettings, draft: SettingsDraft) {
  let settings = withoutLegacyNoiProxy(stored);
  if (stored.gpm.groupId.trim().toLowerCase() === "all") {
    settings = { ...settings, gpm: { ...stored.gpm, groupId: "" } };
  }
  for (const edit of draft.values()) if ("apply" in edit) settings = edit.apply(settings);
  const input = (key: Keys) => {
    const edit = draft.get(key);
    return edit && "input" in edit ? edit.input : "";
  };
  return { settings, novProxyApiKeyInput: input("novKey"), cliproxyApiKeyInput: input("cliKey") };
}

// Reference identity distinguishes retyping the same value while a save is in flight.
export function finishSave(current: SettingsDraft, submitted: SettingsDraft, success: boolean) {
  if (!success) return current;
  const next = new Map(current);
  for (const [key, edit] of submitted) if (current.get(key) === edit) next.delete(key);
  return next;
}
