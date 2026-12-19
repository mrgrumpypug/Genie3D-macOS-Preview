const DEFAULT_HEALTH_ATTEMPTS = 60;
const DEFAULT_HEALTH_INTERVAL_MS = 500;

type RequestOptions = {
  fetchImpl?: typeof fetch;
  sleep?: (milliseconds: number) => Promise<void>;
  healthAttempts?: number;
  healthIntervalMs?: number;
};

const delay = (milliseconds: number) => new Promise<void>(resolve => setTimeout(resolve, milliseconds));

/**
 * Submit one reference-generation request and recover from one supervised
 * backend restart. HTTP errors are returned to the caller unchanged; only a
 * transport failure waits for /health and retries, so RAM/preflight messages
 * remain visible and an active request is never retried concurrently.
 */
export async function postReferenceGeneration(
  api: string,
  body: FormData,
  options: RequestOptions = {},
): Promise<Response> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? delay;
  const healthAttempts = options.healthAttempts ?? DEFAULT_HEALTH_ATTEMPTS;
  const healthIntervalMs = options.healthIntervalMs ?? DEFAULT_HEALTH_INTERVAL_MS;
  const submit = () => fetchImpl(`${api}/text2image`, { method: 'POST', body });

  try {
    return await submit();
  } catch (firstError) {
    for (let attempt = 0; attempt < healthAttempts; attempt += 1) {
      let healthy = false;
      try {
        const health = await fetchImpl(`${api}/health`, { cache: 'no-store' });
        healthy = health.ok;
      } catch {
        // The supervisor is still replacing or booting the backend.
      }
      if (healthy) return submit();
      if (attempt + 1 < healthAttempts) await sleep(healthIntervalMs);
    }
    const reason = firstError instanceof Error ? firstError.message : String(firstError);
    throw new Error(`Backend connection was lost and did not recover in time. ${reason}`);
  }
}
