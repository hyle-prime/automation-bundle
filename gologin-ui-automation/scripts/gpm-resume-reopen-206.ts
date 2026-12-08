import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { GpmApiClient } from "../src/gpm/apiClient.js";
import { resolveExistingRuntime, verifyProfileStopped } from "../src/mcp/profileOwnership.js";
import { WorkspaceOwnership } from "../src/mcp/ownership.js";
const path=resolve("artifacts/gpm-reopen-206.json");
const report=JSON.parse(await readFile(path,"utf8"));
const profileId="a107a3c5-30c4-40a1-a7ca-8cdb7fc5af33";
assert.equal(report.profileId,profileId); assert.equal(report.stopCompleted,true); assert.ok(!report.startCompleted);
const lease=await new WorkspaceOwnership().retain();
try {
  const api=new GpmApiClient({apiVersion:"v3",port:19995});
  const profile=await api.getProfile(profileId);
  assert.equal(profile.id,profileId);
  await verifyProfileStopped(profile);
  // Reconcile the completed close; start exactly once, never close again.
  console.log(JSON.stringify({stage:"verified-stopped-starting-only-206"}));
  const runtime=await api.startProfile(profileId); report.startCompleted=true;
  assert.equal(runtime.profile_id,profileId);
  const binding=await resolveExistingRuntime(profile);
  report.afterPid=binding.browserPid;report.endpoint=binding.endpoint;
  report.profileCountAfter=(await api.listProfiles()).length;
  assert.equal(report.profileCountAfter,report.profileCountBefore);
  report.status="success";delete report.error;
  report.stopReconciledBeforeStart=true;
  console.log(JSON.stringify({stage:"reopened-and-verified",profileId,pid:binding.browserPid,endpoint:binding.endpoint}));
} catch {
  report.status="failed";report.error="Inspect restart outcome before any retry";process.exitCode=1;
  console.log(JSON.stringify({stage:"failed-observe-before-retry",startCompleted:report.startCompleted}));
} finally {
  await lease.release();report.finishedAt=new Date().toISOString();
  await writeFile(path,JSON.stringify(report,null,2));
}
