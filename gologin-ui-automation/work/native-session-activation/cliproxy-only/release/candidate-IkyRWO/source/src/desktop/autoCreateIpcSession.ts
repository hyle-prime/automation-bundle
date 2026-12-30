import { assertStartIntent, type AutoCreateControlTarget } from "../core/autoCreateCapabilities.js";
import type { AutoCreateSnapshot, AutoCreateStartRequest } from "../core/autoCreateTypes.js";

interface Supervisor {
  status(): Promise<AutoCreateSnapshot>;
  snapshot(): AutoCreateSnapshot;
  start(request: AutoCreateStartRequest): Promise<AutoCreateSnapshot>;
}

/** A target identifies the admitted supervisor. A replacement can hydrate an absent registry with a new identity. */
export async function startReplacementAutoCreate<T extends Supervisor>(input: {
  admitted: T;
  target: AutoCreateControlTarget;
  request: AutoCreateStartRequest;
  replace(): Promise<T>;
  isCurrent(supervisor: T): boolean;
  assertAdmission(): void;
}): Promise<T> {
  input.assertAdmission();
  assertStartIntent(input.admitted.snapshot(), input.target, "start");
  const replacement = await input.replace();
  await replacement.status();
  input.assertAdmission();
  if (!input.isCurrent(replacement)) throw new Error("Auto Create state changed. [AC_START_STOPPED]");
  const state = replacement.snapshot();
  assertStartIntent(state, state, "start");
  await replacement.start(input.request);
  return replacement;
}

/** An older supervisor cannot assign a new response revision after its replacement. */
export async function currentAutoCreateStatus<T extends Supervisor>(input: {
  ensure(): Promise<T>;
  isCurrent(supervisor: T): boolean;
  stamp(snapshot: AutoCreateSnapshot): AutoCreateSnapshot;
}): Promise<AutoCreateSnapshot> {
  for (;;) {
    const supervisor = await input.ensure();
    await supervisor.status();
    if (!input.isCurrent(supervisor)) continue;
    return input.stamp(supervisor.snapshot());
  }
}
