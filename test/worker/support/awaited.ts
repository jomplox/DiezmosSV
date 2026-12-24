// Taken before any test fakes the timers.
const { setTimeout: startTimer, clearTimeout: stopTimer } = globalThis;

/** Waits for `event`, and fails by `name` before the test's own limit of 5 s, which names nothing. */
export async function awaited<T>(name: string, event: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooLate = new Promise<never>((_resolve, reject) => {
    timer = startTimer(() => reject(new Error(`Never happened: ${name}`)), 4_000);
  });
  try {
    return await Promise.race([event, tooLate]);
  } finally {
    stopTimer(timer);
  }
}
