import { ChatGptExtensionBridge } from "./chatgptExtensionBridge.js";

let sharedBridge: ChatGptExtensionBridge | undefined;
let sharedBridgeStart: Promise<void> | undefined;

/** Read-only internal hook for trial native peer reconciliation. Never starts
 * the server, and the returned bridge's bootstrap snapshot is not identity
 * proof or authorization. */
export function peekPersistentChatGptBridge(): ChatGptExtensionBridge | undefined {
  return sharedBridge;
}

export function supportsPersistentChatGptBridgeRuntime(): boolean {
  return Boolean(process.versions.electron)
    && (process as NodeJS.Process & { type?: string }).type !== "renderer";
}

export async function acquirePersistentChatGptBridge(): Promise<ChatGptExtensionBridge> {
  if (!sharedBridge) sharedBridge = new ChatGptExtensionBridge();
  const bridge = sharedBridge;
  // A running bridge owns live jobs. Reacquiring it must not refresh the
  // transport file or abandon those jobs when a refresh is temporarily locked.
  if (bridge.endpoint && !sharedBridgeStart) return bridge;
  if (!sharedBridgeStart) {
    sharedBridgeStart = bridge.start()
      .then(() => undefined)
      .catch((error) => {
        if (sharedBridge === bridge && !bridge.endpoint) sharedBridge = undefined;
        throw error;
      })
      .finally(() => {
        sharedBridgeStart = undefined;
      });
  }
  await sharedBridgeStart;
  return bridge;
}

export async function shutdownPersistentChatGptBridge(): Promise<void> {
  const bridge = sharedBridge;
  sharedBridge = undefined;
  await sharedBridgeStart?.catch(() => undefined);
  sharedBridgeStart = undefined;
  await bridge?.stop();
}
