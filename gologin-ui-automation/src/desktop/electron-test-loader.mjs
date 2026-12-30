// Node-only test loader: no Electron APIs are exercised by these transport tests.
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'electron') return { url: 'data:text/javascript,export const app = {}; export const safeStorage = {};', shortCircuit: true };
  return nextResolve(specifier, context);
}
