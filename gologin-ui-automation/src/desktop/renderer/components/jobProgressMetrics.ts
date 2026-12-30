type ProgressLog = { action: string; profile?: string; message?: string };
type ProgressProfile = { name: string; status: string };

const terminalActions = new Set([
  "chatgpt:login_success",
  "chatgpt:already_logged_in",
  "chatgpt:claim_offer_waiting_for_user",
  "chatgpt:claim_offer_completed",
  "chatgpt:manual_action_required",
  "chatgpt:invalid_credentials",
  "chatgpt:invalid_totp",
  "chatgpt:failed",
  "chatgpt:stopped"
]);

export function progressLogMetrics(logs: readonly ProgressLog[], checkLogin: boolean) {
  let terminalProfiles: Set<string> | undefined;
  let batchMessage: string | undefined;
  for (let i = logs.length - 1; i >= 0; i--) {
    const record = logs[i];
    if (checkLogin) {
      if (!record.action.startsWith("chatgpt:")) continue;
      terminalProfiles ??= new Set<string>();
      if (record.profile && terminalActions.has(record.action)) terminalProfiles.add(record.profile);
    } else if (record.action === "create:batch-capability") {
      batchMessage = record.message;
      break;
    }
  }
  return { terminalProfiles, batchMessage };
}

export function progressCounts(
  profiles: Readonly<Record<string, ProgressProfile>>,
  terminalProfiles?: ReadonlySet<string>
) {
  const rows = Object.values(profiles);
  let complete = 0;
  let failed = 0;
  let unknown = 0;
  let activeIndex = -1;
  rows.forEach(({ name, status }, index) => {
    if (status === "failed") failed++;
    if (status === "unknown") unknown++;
    if (status === "failed" || status === "unknown" || status === "skipped"
      || (status === "success" && (!terminalProfiles || terminalProfiles.has(name)))) complete++;
    if (activeIndex < 0 && (status === "running" || status === "creating" || status === "verifying")) {
      activeIndex = index;
    }
  });
  return { total: rows.length, complete, failed, unknown, activeIndex };
}
