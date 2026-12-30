import assert from "node:assert/strict";
import test from "node:test";
import { AutoCreateSupervisor } from "./autoCreateSupervisor.js";

test("Nối stops admitting after transport loss and resumes on a later sweep", async () => {
  let ready = false;
  const supervisor = new AutoCreateSupervisor({
    get noiTransportAvailable() { return ready; },
    proxyPool: { availableCount: 0 },
    maxParallelSlotPipelines: 3
  } as ConstructorParameters<typeof AutoCreateSupervisor>[0]) as unknown as {
    experimentalNoiMode: boolean;
    admitOneVacancy(): Promise<boolean>;
    admitVacancies(signal: AbortSignal, generation: number): Promise<number>;
  };
  supervisor.experimentalNoiMode = true;
  let attempts = 0;
  supervisor.admitOneVacancy = async () => {
    attempts++;
    if (attempts === 1) ready = false;
    return attempts <= 3;
  };
  const sweep = () => supervisor.admitVacancies(new AbortController().signal, 1);
  assert.equal(await sweep(), 0);
  assert.equal(attempts, 0);
  ready = true;
  assert.equal(await sweep(), 1);
  assert.equal(attempts, 1);
  ready = true;
  assert.equal(await sweep(), 2);
  assert.equal(attempts, 4);
});
