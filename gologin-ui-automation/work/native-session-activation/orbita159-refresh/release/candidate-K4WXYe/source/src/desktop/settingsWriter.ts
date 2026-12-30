import type { RuntimeSettings, AutoWindowArrangeStatus } from "../core/types.js";

// Serialize commit and runtime application. An unsuccessful write must never switch the watcher.
export function createSettingsWriter(io: {
  persist(input: RuntimeSettings | boolean): Promise<RuntimeSettings>;
  publish(settings: RuntimeSettings): Promise<RuntimeSettings>;
  status(): AutoWindowArrangeStatus;
  apply(enabled: boolean): Promise<AutoWindowArrangeStatus>;
  defer(enabled: boolean): boolean;
}) {
  let tail = Promise.resolve();
  return (input: RuntimeSettings | boolean) => {
    const result = tail.then(async () => {
      const saved = await io.persist(input);
      const enabled = saved.autoArrangeEnabled;
      const status = io.defer(enabled) ? io.status() : await io.apply(enabled);
      return { settings: await io.publish(saved), status };
    });
    tail = result.then(() => undefined, () => undefined);
    return result;
  };
}
