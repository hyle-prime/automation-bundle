type Cleanup = () => unknown;

// installIpc registers the handler fence first. Keep Native and the
// companion available until Stop finishes releasing the current owner.
export function createIpcDisposer(cleanups: Cleanup[], stopSupervisor: Cleanup): () => Promise<void> {
  let pending: Promise<void> | undefined;
  const run = async (cleanup: Cleanup) => {
    try { await cleanup(); }
    catch { console.warn("[OPERATOR_DISPOSE_FAILED]"); }
  };
  return () => {
    if (pending) return pending;
    const [fence, ...dependencies] = cleanups.splice(0);
    let complete!: () => void;
    pending = new Promise<void>(resolve => { complete = resolve; });
    const drain = async () => {
      const fenced = fence && run(fence);
      await run(stopSupervisor);
      await Promise.all([fenced, ...dependencies.map(run)]);
    };
    void drain().then(complete, complete);
    return pending;
  };
}
