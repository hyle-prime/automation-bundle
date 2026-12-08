import type { AutoWindowArrangeStatus } from "./types.js";
import { autoWindowArrangeControl } from "./autoWindowArrangeControl.js";
import { autoWindowArrangeWatcher } from "./autoWindowArrangeWatcher.js";

export function getAutoWindowArrangeStatus(): AutoWindowArrangeStatus {
  const watcher = autoWindowArrangeWatcher.getStatus();
  return {
    enabled: watcher.enabled && autoWindowArrangeControl.isEnabled(),
    monitorActive: watcher.monitorActive,
    arranging: watcher.arranging || autoWindowArrangeControl.getActiveCount() > 0,
    activeAutomaticArranges: Number(watcher.arranging) + autoWindowArrangeControl.getActiveCount()
  };
}

export async function setAutoWindowArrangeEnabled(enabled: boolean): Promise<AutoWindowArrangeStatus> {
  if (enabled) {
    await autoWindowArrangeControl.setEnabled(true);
    await autoWindowArrangeWatcher.setEnabled(true);
  } else {
    const watcherIdle = autoWindowArrangeWatcher.setEnabled(false);
    const automaticTasksIdle = autoWindowArrangeControl.setEnabled(false);
    await Promise.all([watcherIdle, automaticTasksIdle]);
  }
  return getAutoWindowArrangeStatus();
}

export function stopAutoWindowArrange(): void {
  autoWindowArrangeWatcher.stop();
  void autoWindowArrangeControl.setEnabled(false);
}
