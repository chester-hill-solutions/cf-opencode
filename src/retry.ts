import { policyBackend as backend } from "./blood/api-policy"

/** Retry an async operation with linear backoff. */
export async function withRetries<T>(
  fn: () => Promise<T>,
  options: { attempts?: number; delayMs?: number; shouldRetry?: (error: unknown) => boolean } = {},
): Promise<T> {
  const attempts = options.attempts ?? backend.linearRetryAttempts()
  const delayMs = options.delayMs
  let lastError: unknown

  for (let attempt = 0; ; attempt++) {
    const step = backend.linearRetryStep(attempt, attempts)
    if (step === "stop") throw lastError
    try {
      return await fn()
    } catch (error) {
      lastError = error
      if (options.shouldRetry && !options.shouldRetry(error)) throw error
      if (step === "callAndWaitOnFailure") {
        await new Promise((resolve) => setTimeout(resolve, backend.linearRetryDelay(attempt, delayMs)))
      }
    }
  }
}
