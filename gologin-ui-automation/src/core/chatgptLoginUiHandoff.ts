import {waitForNoiStartup} from './autoCreateNoiProductionBridge.js';

export async function waitForNoiLaunch(uiReady: Promise<void>, fullRun: Promise<unknown>,
  signal: AbortSignal, abort: (reason: unknown) => void, timeoutMs = 90_000,
  creation?: { committed: Promise<void>; timeoutMs: number }) {
  try {
    if (creation) {
      // Profile creation and extension discovery precede window placement.
      await waitForNoiStartup(creation.committed, fullRun, signal, creation.timeoutMs);
    }
    await waitForNoiStartup(uiReady, fullRun, signal, timeoutMs);
  } catch(error) { abort(error); await fullRun.catch(() => undefined); throw error; }
}

/** Serial handover from a caller-held UI lease to independently queued work. */
export function createLoginUiHandoff(signal: AbortSignal | undefined,
  shared?: <T>(task: () => Promise<T>) => Promise<T>) {
  let tail: Promise<unknown> = Promise.resolve(), handedOver = false;
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const result = tail.catch(() => undefined).then(task);
    tail = result.then(() => undefined, () => undefined);
    return result;
  };
  const run = <T>(task: () => Promise<T>) => serial(async () => {
    signal?.throwIfAborted();
    const checked = async () => { signal?.throwIfAborted(); return task(); };
    return handedOver && shared ? shared(checked) : checked();
  });
  const handover = (notify: () => unknown | Promise<unknown>) => serial(async () => {
    signal?.throwIfAborted();
    handedOver = true;
    await notify();
  });
  return { run, handover };
}
