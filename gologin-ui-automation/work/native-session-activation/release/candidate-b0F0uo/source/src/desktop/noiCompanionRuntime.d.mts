import type { NativeReleaseTrust } from './noiReleaseGate.mjs';
export function verifyCompanionInstallation(trust: NativeReleaseTrust): Promise<boolean>;
export function inspectCompanionListener(): Promise<'ready' | 'absent' | 'conflict'>;
export function launchCompanion(launcher: string): Promise<void>;
