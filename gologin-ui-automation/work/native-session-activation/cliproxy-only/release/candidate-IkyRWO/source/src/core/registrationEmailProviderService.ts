import type { OtpGmailLease, RegistrationEmailProviderId } from "./chatgptRegistrationTypes.js";
import { resolveRegistrationEmailProvider } from "./chatgptRegistrationTypes.js";
import { listGmail94Services, requireGmail94Client, type Gmail94Lease } from "./gmail94Service.js";
import { cancelOtpGmailOrderIfUnused, createOtpGmailOrder, listOtpGmailServices, waitForOtpGmailOtp } from "./otpGmailService.js";
import { abortableDelay } from "../utils/retry.js";
import type { Logger } from "../utils/logger.js";

export type RegistrationEmailLease = (OtpGmailLease & { provider: "otpgmail" }) | Gmail94Lease;
export const GMAIL94_BATCH_CREATE_MIN_INTERVAL_MS = 1_100;

export interface RegistrationEmailOrderRequest {
  provider?: RegistrationEmailProviderId;
  runId: string;
  serviceCode: string;
  idempotencyKey?: string;
  signal?: AbortSignal;
  projectRoot?: string;
}

export type RegistrationEmailOrderFactory = (
  options: RegistrationEmailOrderRequest
) => Promise<RegistrationEmailLease>;

export async function listRegistrationEmailServices(provider?: RegistrationEmailProviderId, options: { signal?: AbortSignal; projectRoot?: string } = {}) {
  return resolveRegistrationEmailProvider(provider) === "gmail94"
    ? listGmail94Services(options)
    : listOtpGmailServices(options);
}

export async function createRegistrationEmailOrder(
  options: RegistrationEmailOrderRequest
): Promise<RegistrationEmailLease> {
  if (resolveRegistrationEmailProvider(options.provider) === "gmail94") {
    return (await requireGmail94Client(options.projectRoot)).createOrder(options);
  }
  return { ...await createOtpGmailOrder(options), provider: "otpgmail" };
}

export function createBatchRegistrationEmailOrderFactory({
  provider,
  createOrder = createRegistrationEmailOrder,
  now = Date.now,
  sleep = abortableDelay
}: {
  provider: RegistrationEmailProviderId;
  createOrder?: RegistrationEmailOrderFactory;
  now?: () => number;
  sleep?: typeof abortableDelay;
}): RegistrationEmailOrderFactory {
  if (resolveRegistrationEmailProvider(provider) !== "gmail94") return createOrder;
  let tail: Promise<void> = Promise.resolve();
  let nextCreateStartedAt = 0;
  return (options) => {
    const create = tail
      .catch(() => undefined)
      .then(async () => {
        options.signal?.throwIfAborted();
        const waitMs = Math.max(0, nextCreateStartedAt - now());
        if (waitMs > 0) await sleep(waitMs, options.signal);
        options.signal?.throwIfAborted();
        nextCreateStartedAt = now() + GMAIL94_BATCH_CREATE_MIN_INTERVAL_MS;
        return createOrder(options);
      });
    tail = create.then(() => undefined, () => undefined);
    return create;
  };
}

export async function waitForRegistrationEmailOtp(options: {
  lease: RegistrationEmailLease;
  timeoutMs: number;
  notBefore?: string;
  profileName?: string;
  logger?: Logger;
  signal?: AbortSignal;
  projectRoot?: string;
}) {
  if (resolveRegistrationEmailProvider(options.lease.provider) === "gmail94") {
    return (await requireGmail94Client(options.projectRoot)).waitForOtp({ ...options, lease: options.lease as Gmail94Lease });
  }
  const result = await waitForOtpGmailOtp(options);
  return { ...result, lease: { ...result.lease, provider: "otpgmail" as const } };
}

export async function cancelRegistrationEmailOrderIfUnused(options: { lease: RegistrationEmailLease; signal?: AbortSignal; projectRoot?: string }) {
  if (resolveRegistrationEmailProvider(options.lease.provider) === "gmail94") {
    // Gmail94's published API has no cancel endpoint. Do not guess one or purchase a replacement.
    return { lease: options.lease, cancelled: false, supported: false };
  }
  const result = await cancelOtpGmailOrderIfUnused(options);
  return {
    ...result,
    lease: { ...result.lease, provider: "otpgmail" as const },
    supported: true
  };
}
