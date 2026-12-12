/**
 * Race a promise against a timeout and clear the timer when either settles.
 * A factory may be used when constructing the timeout error needs context.
 */
export function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  error: string | (() => Error),
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(typeof error === 'function' ? error() : new Error(error));
    }, ms);
  });

  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}
