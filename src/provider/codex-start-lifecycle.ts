export interface ReapableStartResource {
  stop(): Promise<void>;
}

export interface PendingStart<T extends ReapableStartResource> {
  promise: Promise<T>;
  controller: AbortController;
  resource?: T;
}

/** Cancel startup, stop any process-owning resource, and bound both waits. */
export async function cancelPendingStart<T extends ReapableStartResource>(start: PendingStart<T>, timeoutMs = 8000): Promise<void> {
  start.controller.abort(new Error("Codex session startup was cancelled."));
  let settled = false;
  let resource = start.resource;
  try {
    const result = await waitFor(start.promise.then(value => ({ value }), () => ({})), timeoutMs);
    if ("value" in result) resource = result.value;
    settled = true;
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "Pending Codex start timed out.") throw error;
  }
  resource ??= start.resource;
  await resource?.stop();
  if (!settled) {
    try { await waitFor(start.promise.then(() => undefined, () => undefined), 3000); }
    catch { throw new Error("Codex session startup did not settle after its process was stopped."); }
  }
}

async function waitFor<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Pending Codex start timed out.")), timeoutMs);
      timer.unref();
    })]);
  } finally { if (timer) clearTimeout(timer); }
}
