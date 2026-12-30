/** Wait for both the login result and the enclosing Quick Create lifecycle.
 * A rejected login must not let Stop acknowledge before Quick Create finally
 * releases UI locks, diagnostics and in-memory credentials. */
export async function drainAutoCreateLogin<TLogin, TRun>(
  loginCompletion: Promise<TLogin>,
  fullRun: Promise<TRun>
): Promise<TLogin> {
  const [login, run] = await Promise.allSettled([loginCompletion, fullRun]);
  if (login.status === "rejected") throw login.reason;
  if (run.status === "rejected") throw run.reason;
  return login.value;
}
