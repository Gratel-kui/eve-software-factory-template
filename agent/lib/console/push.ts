import { createHmac } from "node:crypto";

/**
 * Pushes run events to factory-console's `POST /api/ingest/events`.
 *
 * @remarks
 * Configured by two env vars, both optional: with either missing, pushing is
 * a no-op, so a deployment that does not run the console is unaffected.
 *
 * - `CONSOLE_INGEST_URL`: the full endpoint URL.
 * - `CONSOLE_INGEST_SECRET`: the shared HMAC secret.
 *
 * The body is signed as `HMAC-SHA256(secret, "<x-timestamp>.<body>")`, hex,
 * sent as `x-signature`. The console refuses a timestamp more than five
 * minutes off, and drops an event id it already applied, so a retry after a
 * lost response is safe.
 */

export interface ConsoleEvent {
  readonly at: string;
  readonly id: string;
  readonly item: {
    readonly key: string;
    readonly requester: string;
    readonly source: "github" | "teams";
    readonly title: string;
  };
  readonly n: number;
  readonly type: string;
  readonly workspace: {
    readonly handle: string;
    readonly name: string;
    readonly repo: string;
  };
  readonly [field: string]: unknown;
}

export const PUSH_TIMEOUT_MS = 10_000;
export const PUSH_ATTEMPTS = 3;
const RETRY_BASE_MS = 500;

/** Hex HMAC-SHA256 of `${timestamp}.${body}`, as the console verifies it. */
export const signIngest = (
  secret: string,
  timestamp: string,
  body: string
): string =>
  createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");

export interface PushDeps {
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

const wait = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/** A 4xx other than a rate limit or timeout will not succeed on retry. */
const retryable = (status: number) =>
  status >= 500 || status === 429 || status === 408;

/**
 * Sends a batch of events, retrying transient failures.
 *
 * @remarks
 * Never throws: a lost event must not fail the agent turn it describes.
 *
 * @returns Whether the console accepted the batch.
 */
export const pushEvents = async (
  events: readonly ConsoleEvent[],
  deps: PushDeps = {}
): Promise<boolean> => {
  const url = process.env.CONSOLE_INGEST_URL;
  const secret = process.env.CONSOLE_INGEST_SECRET;
  if (!(url && secret) || events.length === 0) {
    return false;
  }
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? wait;
  const body = JSON.stringify({ events });

  for (let attempt = 1; attempt <= PUSH_ATTEMPTS; attempt += 1) {
    // Attempts are sequential on purpose: each waits out a backoff first.
    // Re-sign each attempt so a slow retry stays inside the console's window.
    const timestamp = String(now());
    let status = 0;
    try {
      // biome-ignore lint/performance/noAwaitInLoops: retries are sequential by design
      const response = await doFetch(url, {
        body,
        headers: {
          "content-type": "application/json",
          "x-signature": signIngest(secret, timestamp, body),
          "x-timestamp": timestamp,
        },
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
      });
      if (response.ok) {
        return true;
      }
      ({ status } = response);
      if (!retryable(status)) {
        console.warn("console ingest rejected", { status });
        return false;
      }
    } catch (error) {
      console.warn("console ingest failed", {
        attempt,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (attempt < PUSH_ATTEMPTS) {
      await sleep(RETRY_BASE_MS * 2 ** (attempt - 1));
    }
  }
  console.warn("console ingest gave up", { events: events.length });
  return false;
};
