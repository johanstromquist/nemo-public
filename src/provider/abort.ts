export function abortError(signal: AbortSignal | undefined, fallbackMessage: string): Error {
  return signal?.reason instanceof Error ? signal.reason : new Error(fallbackMessage);
}

export function throwIfAborted(signal: AbortSignal | undefined, fallbackMessage: string): void {
  if (signal?.aborted) throw abortError(signal, fallbackMessage);
}

export function waitWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined, fallbackMessage: string): Promise<T> {
  if (!signal) return promise;
  throwIfAborted(signal, fallbackMessage);
  return new Promise<T>((resolve, reject) => {
    const cleanup = (): void => signal.removeEventListener("abort", onAbort);
    const onAbort = (): void => { cleanup(); reject(abortError(signal, fallbackMessage)); };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
  });
}
