import type { NativeReleaseTrust } from './noiReleaseGate.mjs';
export function verifyCompanionInstallation(trust: NativeReleaseTrust): Promise<boolean>;
export function inspectCompanionListener(): Promise<'ready' | 'absent' | 'conflict' | 'native-missing' | 'proof-missing' | 'broker-missing'>;
export function launchCompanion(launcher: string, recover?: boolean, signal?: AbortSignal): Promise<{
  exit: Promise<"failed-absent" | "deferred" | "unconfirmed">;
}>;
