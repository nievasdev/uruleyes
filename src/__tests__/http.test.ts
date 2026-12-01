/**
 * HTTP helpers shared by every scraper (http.ts): the User-Agent, pauses, fetch with a timeout and
 * downloading IMPO's HTML with retries (R-105, R-106). `fetch` is stubbed and time is faked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { USER_AGENT, sleep, fetchWithTimeout, downloadHtml } from "../comun/http";

const URL = "https://www.impo.com.uy/bases/leyes/19889-2020";
const SLEEP_MS = 500;
const TIMEOUT_MS = 30_000;
const FIRST_BACKOFF_MS = 1_000;
const SECOND_BACKOFF_MS = 2_000;
const SECOND_ATTEMPT = 2;
const MAX_ATTEMPTS = 3;
const HTTP_OK = 200;
const HTTP_SERVER_ERROR = 500;
/** "Artículo" in ISO-8859-1, where the í is a single byte that is not valid UTF-8 on its own. */
const LATIN1_ARTICULO = Buffer.from("Artículo", "latin1");
/** Raw bytes: unlike a string body, they make `Response` add no Content-Type of its own. */
const UTF8_ARTICULO = Buffer.from("Artículo", "utf8");

function htmlResponse({ body, contentType, status = HTTP_OK }: {
  body: BodyInit;
  contentType: string | null;
  status?: number;
}): Response {
  const headers = contentType === null ? undefined : { "content-type": contentType };
  return new Response(body, { status, headers });
}

function requestHeaders(fetchStub: ReturnType<typeof vi.fn>): Record<string, string> {
  return (fetchStub.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
}

/** Runs `downloadHtml` letting every backoff elapse, and returns what it resolved or threw. */
async function downloadSettled(url: string): Promise<{ html?: string; error?: Error }> {
  const settled = downloadHtml(url).then(html => ({ html }), (error: Error) => ({ error }));
  await vi.runAllTimersAsync();
  return settled;
}

describe("http", () => {
  let fetchStub: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    fetchStub = vi.fn();
    vi.stubGlobal("fetch", fetchStub);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  describe("USER_AGENT", () => {
    it("never contains 'bot': Parliament's firewall cuts any User-Agent that does", () => {
      expect(USER_AGENT).not.toMatch(/bot/i);
    });

    it("names the project so the sites know who is asking", () => {
      expect(USER_AGENT).toContain("uruleyes.uy");
    });
  });

  describe("sleep", () => {
    it("resolves only after the given time", async () => {
      const done = vi.fn();
      void sleep(SLEEP_MS).then(done);

      await vi.advanceTimersByTimeAsync(SLEEP_MS - 1);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toHaveBeenCalledOnce();
    });
  });

  describe("fetchWithTimeout", () => {
    it("sends the project User-Agent and asks for JSON by default", async () => {
      fetchStub.mockResolvedValue(htmlResponse({ body: "{}", contentType: "application/json" }));

      await fetchWithTimeout({ url: URL });

      expect(requestHeaders(fetchStub)).toEqual({ "User-Agent": USER_AGENT, Accept: "application/json" });
    });

    it("sends the User-Agent and Accept it is given", async () => {
      fetchStub.mockResolvedValue(htmlResponse({ body: "", contentType: "text/html" }));

      await fetchWithTimeout({ url: URL, accept: "text/html", userAgent: "Mozilla/5.0" });

      expect(requestHeaders(fetchStub)).toEqual({ "User-Agent": "Mozilla/5.0", Accept: "text/html" });
    });

    it("aborts the request when it takes longer than the timeout", async () => {
      fetchStub.mockImplementation((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      }));

      const pending = fetchWithTimeout({ url: URL, timeoutMs: TIMEOUT_MS }).catch((error: Error) => error);
      await vi.advanceTimersByTimeAsync(TIMEOUT_MS);

      expect(await pending).toEqual(new Error("aborted"));
    });

    it("does not abort before the timeout", async () => {
      let signal: AbortSignal | undefined;
      fetchStub.mockImplementation((_url: string, init: RequestInit) => {
        signal = init.signal ?? undefined;
        return new Promise(() => {});
      });

      void fetchWithTimeout({ url: URL, timeoutMs: TIMEOUT_MS });
      await vi.advanceTimersByTimeAsync(TIMEOUT_MS - 1);

      expect(signal?.aborted).toBe(false);
    });

    it("waits 30 seconds by default", async () => {
      let signal: AbortSignal | undefined;
      fetchStub.mockImplementation((_url: string, init: RequestInit) => {
        signal = init.signal ?? undefined;
        return new Promise(() => {});
      });

      void fetchWithTimeout({ url: URL });
      await vi.advanceTimersByTimeAsync(TIMEOUT_MS - 1);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal?.aborted).toBe(true);
    });

    it("leaves no timer behind once the response arrives", async () => {
      fetchStub.mockResolvedValue(htmlResponse({ body: "{}", contentType: "application/json" }));

      await fetchWithTimeout({ url: URL });

      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe("downloadHtml", () => {
    it("asks for HTML", async () => {
      fetchStub.mockResolvedValue(htmlResponse({ body: "<html></html>", contentType: "text/html; charset=utf-8" }));

      await downloadSettled(URL);

      expect(requestHeaders(fetchStub).Accept).toBe("text/html");
    });

    it("decodes with the charset the server declares (IMPO uses ISO-8859-1)", async () => {
      fetchStub.mockResolvedValue(htmlResponse({ body: LATIN1_ARTICULO, contentType: "text/html; charset=ISO-8859-1" }));

      expect(await downloadSettled(URL)).toEqual({ html: "Artículo" });
    });

    it("decodes as UTF-8 when there is no Content-Type at all", async () => {
      fetchStub.mockResolvedValue(htmlResponse({ body: UTF8_ARTICULO, contentType: null }));

      expect(await downloadSettled(URL)).toEqual({ html: "Artículo" });
    });

    it("decodes as UTF-8 when the Content-Type has no charset", async () => {
      fetchStub.mockResolvedValue(htmlResponse({ body: UTF8_ARTICULO, contentType: "text/html" }));

      expect(await downloadSettled(URL)).toEqual({ html: "Artículo" });
    });

    it("accepts spaces around the declared charset", async () => {
      fetchStub.mockResolvedValue(htmlResponse({ body: LATIN1_ARTICULO, contentType: "text/html; charset= ISO-8859-1 ;" }));

      expect(await downloadSettled(URL)).toEqual({ html: "Artículo" });
    });

    it("decodes as UTF-8 when the declared charset is unknown", async () => {
      fetchStub.mockResolvedValue(htmlResponse({ body: "Artículo", contentType: "text/html; charset=klingon" }));

      expect(await downloadSettled(URL)).toEqual({ html: "Artículo" });
    });

    it("retries a failed attempt and returns the page when a retry works", async () => {
      fetchStub
        .mockRejectedValueOnce(new TypeError("fetch failed"))
        .mockResolvedValue(htmlResponse({ body: "ok", contentType: "text/html" }));

      expect(await downloadSettled(URL)).toEqual({ html: "ok" });
      expect(fetchStub).toHaveBeenCalledTimes(SECOND_ATTEMPT);
    });

    it("waits 1 s and then 2 s between attempts", async () => {
      fetchStub.mockResolvedValue(htmlResponse({ body: "", contentType: "text/html", status: HTTP_SERVER_ERROR }));

      void downloadHtml(URL).catch(() => {});
      await vi.advanceTimersByTimeAsync(FIRST_BACKOFF_MS - 1);
      expect(fetchStub).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchStub).toHaveBeenCalledTimes(SECOND_ATTEMPT);
      await vi.advanceTimersByTimeAsync(SECOND_BACKOFF_MS - 1);
      expect(fetchStub).toHaveBeenCalledTimes(SECOND_ATTEMPT);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchStub).toHaveBeenCalledTimes(MAX_ATTEMPTS);
    });

    it("fails right after the third attempt, without waiting again", async () => {
      fetchStub.mockResolvedValue(htmlResponse({ body: "", contentType: "text/html", status: HTTP_SERVER_ERROR }));
      const failed = vi.fn();

      void downloadHtml(URL).catch(failed);
      await vi.advanceTimersByTimeAsync(FIRST_BACKOFF_MS + SECOND_BACKOFF_MS);

      expect(failed).toHaveBeenCalledOnce();
    });

    it("gives up after three attempts, saying why the last one failed", async () => {
      fetchStub.mockResolvedValue(htmlResponse({ body: "", contentType: "text/html", status: HTTP_SERVER_ERROR }));

      const { error } = await downloadSettled(URL);

      expect(fetchStub).toHaveBeenCalledTimes(MAX_ATTEMPTS);
      expect(error?.message).toBe(`Failed after ${MAX_ATTEMPTS} attempts: Error: HTTP ${HTTP_SERVER_ERROR}`);
    });
  });
});
