import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { GpmApiClient } from "../src/gpm/apiClient.js";
import { resolveExistingRuntime, resolveProfileDirectory, verifyProfileStopped } from "../src/mcp/profileOwnership.js";
import { WorkspaceOwnership } from "../src/mcp/ownership.js";

// Reload ONLY the existing profile-207 to validate the user-requested checkout fix.
// No generic profile lifecycle capability is enabled in the MCP configuration.
const profileId = "f0007d65-f60b-4030-9646-a51b73220cc3";
const run = promisify(execFile);
const inspect = async () => {
  const command = String.raw`
$ErrorActionPreference='Stop'
@(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'chrome.exe' -and $_.CommandLine -notmatch '--type=' -and $_.CommandLine -match 'GPM_Profile' } | ForEach-Object {
$dirs=@([regex]::Matches($_.CommandLine,'--user-data-dir(?:=|\s+)(?:"([^"]*)"|([^\s"]+))') | ForEach-Object {if($_.Groups[1].Success){$_.Groups[1].Value}else{$_.Groups[2].Value}})
[pscustomobject]@{pid=[int]$_.ProcessId;startedAt=$_.CreationDate.ToUniversalTime().ToString('o');directories=$dirs}
}) | ConvertTo-Json -Depth 4 -Compress
`;
  const { stdout } = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { windowsHide: true, timeout: 10_000 });
  const parsed = JSON.parse(stdout || "[]");
  return (Array.isArray(parsed) ? parsed : [parsed]) as Array<{pid:number;startedAt:string;directories:string[]}>;
};
const api = new GpmApiClient({ apiVersion:"v3", port:19995 });
const lease = await new WorkspaceOwnership().retain();
const report: Record<string, unknown> = { profileId, startedAt:new Date().toISOString(), profileCreateCalls:0, profileDeleteCalls:0, stoppedOtherProfiles:0 };
try {
  const profiles = await api.listProfiles();
  const profile = await api.getProfile(profileId);
  assert.equal(profile.id, profileId); assert.equal(profile.name, "profile-207");
  const directory = await resolveProfileDirectory(profile);
  const before = await inspect();
  const selected = before.filter(row => row.directories.length === 1 && row.directories[0]!.toLowerCase() === directory.toLowerCase());
  assert.equal(selected.length, 1, "Exactly one profile207 process required before authorized restart");
  const others = before.filter(row => row.pid !== selected[0]!.pid);
  report.otherProcessesBefore=others.map(row=>({pid:row.pid,startedAt:row.startedAt}));
  report.beforePid = selected[0]!.pid; report.profileCountBefore = profiles.length;
  console.log(JSON.stringify({ stage:"verified",profileId,pid:selected[0]!.pid,otherBrowsers:others.length }));
  await api.stopProfile(profileId); report.stopCompleted = true;
  const deadline=Date.now()+10_000;
  while (true) {
    try { await verifyProfileStopped(profile); break; }
    catch (error) {
      if ((error as {code?:string}).code!=="profile_running" || Date.now()>=deadline) throw error;
      await new Promise(done=>setTimeout(done,100));
    }
  }
  console.log(JSON.stringify({ stage:"stopped-only-207" }));
  const runtime = await api.startProfile(profileId); report.startCompleted = true;
  assert.equal(runtime.profile_id, profileId);
  const binding = await resolveExistingRuntime(profile);
  report.afterPid=binding.browserPid; report.endpoint=binding.endpoint;
  const after=await inspect();
  report.otherProcessIdentitiesPreserved=others.every(row => after.some(current => current.pid===row.pid && current.startedAt===row.startedAt));
  report.profileCountAfter=(await api.listProfiles()).length;
  assert.equal(report.otherProcessIdentitiesPreserved,true); assert.equal(report.profileCountAfter,profiles.length);
  report.status="success";
  console.log(JSON.stringify({stage:"reopened-and-verified",profileId,pid:binding.browserPid,endpoint:binding.endpoint,othersPreserved:true}));
} catch {
  report.status="failed"; report.error="Restart outcome requires inspection; no automatic retry.";
  process.exitCode=1;
  console.log(JSON.stringify({stage:"failed-observe-before-retry",stopCompleted:report.stopCompleted,startCompleted:report.startCompleted}));
} finally {
  await lease.release();
  report.finishedAt=new Date().toISOString();
  await writeFile(resolve("artifacts/gpm-reopen-207.json"),JSON.stringify(report,null,2));
}

