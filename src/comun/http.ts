/**
 * HTTP helpers shared by every scraper: the project's User-Agent, pauses, fetch with a timeout,
 * and downloading HTML pages with retries.
 */

/**
 * Identifies the project to the sites it reads. Never put "bot" in it: Parliament's firewall cuts
 * the HTTP/2 stream for any User-Agent containing it (even Googlebot's; found on 2026-08-25).
 */
export const USER_AGENT = "Uruleyes/0.1 (+https://uruleyes.uy)";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 3;
const FIRST_BACKOFF_MS = 1_000;
const BACKOFF_GROWTH = 2;

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

interface TimedRequest {
  url: string;
  timeoutMs?: number;
  accept?: string;
  userAgent?: string;
}

/** `fetch` that aborts after `timeoutMs` (30 s by default), with the project's User-Agent. */
export async function fetchWithTimeout({
  url,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  accept = "application/json",
  userAgent = USER_AGENT,
}: TimedRequest): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { headers: { "User-Agent": userAgent, Accept: accept }, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Downloads an HTML page decoded with the charset the server declares (IMPO answers in
 * ISO-8859-1), falling back to UTF-8. Retries any failure up to three times, waiting 1 s and 2 s.
 */
export function downloadHtml(url: string): Promise<string> {
  return withRetries(async () => {
    const response = await fetchWithTimeout({ url, accept: "text/html" });
    if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
    return decode(await response.arrayBuffer(), declaredCharset(response));
  });
}

type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

async function withRetries<T>(attempt: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attemptNumber = 1; attemptNumber <= MAX_ATTEMPTS; attemptNumber++) {
    const outcome = await settle(attempt);
    if (outcome.ok) return outcome.value;
    lastError = outcome.error;
    if (attemptNumber < MAX_ATTEMPTS) await sleep(backoffAfter(attemptNumber));
  }
  throw new Error(`Failed after ${MAX_ATTEMPTS} attempts: ${lastError}`);
}

async function settle<T>(attempt: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await attempt() };
  } catch (error) {
    return { ok: false, error };
  }
}

/** Exponential backoff: 1 s after the first failure, 2 s after the second. */
function backoffAfter(attemptNumber: number): number {
  return FIRST_BACKOFF_MS * BACKOFF_GROWTH ** (attemptNumber - 1);
}

/** The charset in Content-Type, if any. `TextDecoder` ignores the spaces around it. */
function declaredCharset(response: Response): string | undefined {
  return response.headers.get("content-type")?.match(/charset=([^;]+)/i)?.[1];
}

/** Without a charset `TextDecoder` already decodes UTF-8; an unknown one falls back to it too. */
function decode(body: ArrayBuffer, charset: string | undefined): string {
  try {
    return new TextDecoder(charset).decode(body);
  } catch {
    return new TextDecoder("utf-8").decode(body);
  }
}
