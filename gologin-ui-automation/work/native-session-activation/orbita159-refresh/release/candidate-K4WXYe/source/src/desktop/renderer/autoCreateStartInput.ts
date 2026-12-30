import { autoCreateStartErrorMessage } from "./autoCreateStartError.js";

/** Keep rejected admission input only in the existing masked field. Never restore
 * a copied value: Clear, Stop, unmount and running snapshots remain authoritative. */
export async function submitAutoCreateInput<T>(read: () => string, clear: () => void,
  submit: (text: string) => Promise<T>): Promise<T> {
  try {
    const result = await submit(read());
    clear();
    return result;
  } catch (error) {
    if (!/\[AC_START_(NOI_RECONCILE|OWNER_RECONCILE|OWNER_UNRESOLVED|STOP_UNCONFIRMED)\]/.test(autoCreateStartErrorMessage(error))) clear();
    throw error;
  }
}
