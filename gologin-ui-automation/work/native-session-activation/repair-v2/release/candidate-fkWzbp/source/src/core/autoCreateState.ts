import { randomUUID } from "node:crypto";
import {
  AUTO_CREATE_MAX_SLOTS,
  autoCreateStateOccupiesSlot,
  type AutoCreatePersistedSlot,
  type AutoCreateProfileState,
  type AutoCreateRegistry
} from "./autoCreateTypes.js";

export function occupiedAutoCreateSlots(registry: AutoCreateRegistry): number {
  return registry.slots.filter((slot) => autoCreateStateOccupiesSlot(slot.state)).length;
}

export function reserveAutoCreateSlot(
  registry: AutoCreateRegistry,
  now = new Date().toISOString(),
  operationId: string = randomUUID()
): AutoCreatePersistedSlot | null {
  const target = Math.min(AUTO_CREATE_MAX_SLOTS, registry.targetSlots);
  if (occupiedAutoCreateSlots(registry) >= target) return null;
  const occupiedNumbers = new Set(registry.slots
    .filter((slot) => autoCreateStateOccupiesSlot(slot.state))
    .map((slot) => slot.slot));
  const slotNumber = Array.from({ length: target }, (_, index) => index + 1)
    .find((slot) => !occupiedNumbers.has(slot));
  if (!slotNumber) return null;
  const slot: AutoCreatePersistedSlot = {
    slot: slotNumber,
    operationId,
    ownerGeneration: registry.generation,
    ownerRevision: 1,
    state: "CREATE_INTENT",
    loginAttempts: 0,
    proxyFailureCount: 0,
    createdAt: now,
    updatedAt: now,
    phaseEnteredAt: now
  };
  registry.slots = [...registry.slots.filter((entry) => entry.slot !== slotNumber), slot]
    .sort((left, right) => left.slot - right.slot);
  registry.updatedAt = now;
  return slot;
}

export function transitionAutoCreateSlot(
  registry: AutoCreateRegistry,
  slotNumber: number,
  operationId: string,
  state: AutoCreateProfileState,
  fields: Partial<Omit<AutoCreatePersistedSlot, "slot" | "operationId" | "state" | "createdAt">> = {},
  now = new Date().toISOString()
): AutoCreatePersistedSlot {
  const index = registry.slots.findIndex((slot) => slot.slot === slotNumber);
  if (index < 0) throw new Error(`Auto Create slot ${slotNumber} does not exist.`);
  const current = registry.slots[index]!;
  if (current.operationId !== operationId) throw new Error(`Auto Create slot ${slotNumber} operation changed.`);
  const next: AutoCreatePersistedSlot = { ...current, ...fields, state, updatedAt: now,
    ownerRevision: (current.ownerRevision ?? 0) + 1,
    phaseEnteredAt: current.state === state ? (current.phaseEnteredAt ?? now) : now };
  registry.slots = registry.slots.map((slot, candidate) => candidate === index ? next : slot);
  registry.updatedAt = now;
  return next;
}

export function removeAutoCreateSlot(
  registry: AutoCreateRegistry,
  slotNumber: number,
  operationId: string,
  now = new Date().toISOString()
): void {
  const current = registry.slots.find((slot) => slot.slot === slotNumber);
  if (!current || current.operationId !== operationId) return;
  registry.slots = registry.slots.filter((slot) => slot !== current);
  registry.updatedAt = now;
}
