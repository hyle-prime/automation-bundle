import { ChatGptExtensionBridge } from "./chatgptExtensionBridge.js";

let sharedBridge: ChatGptExtensionBridge | undefined;
let sharedBridgeStart: Promise<void> | undefined;

export function supportsPersistentChatGptBridgeRuntime(): boolean {
  return Boolean(process.versions.electron)
    && (process as NodeJS.Process & { type?: string }).type !== "renderer";
}

export async function acquirePersistentChatGptBridge(): Promise<ChatGptExtensionBridge> {
  if (!sharedBridge) sharedBridge = new ChatGptExtensionBridge();
  const bridge = sharedBridge;
  if (!sharedBridgeStart) {
    sharedBridgeStart = bridge.start()
      .then(() => undefined)
      .catch((error) => {
        if (sharedBridge === bridge) sharedBridge = undefined;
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
