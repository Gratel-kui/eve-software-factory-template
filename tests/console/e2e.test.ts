/**
 * End to end against a running factory-console: drives the real instrumentation
 * file with synthetic eve events and a real HTTP round trip.
 *
 *   CONSOLE_E2E_URL=http://localhost:3000 CONSOLE_E2E_SECRET=... pnpm test tests/console/e2e
 *
 * Skipped unless CONSOLE_E2E_URL is set. The console must run with the same
 * `CONSOLE_INGEST_SECRET`, and its database must be migrated.
 */
import { describe, expect, test, vi } from "vitest";
import instrumentation from "#instrumentation/factory_console.js";
import { signIngest } from "#lib/console/push.js";

const base = process.env.CONSOLE_E2E_URL;
const secret = process.env.CONSOLE_E2E_SECRET ?? "";
const run = base ? describe : describe.skip;

const sessionId = `e2e_${Date.now()}`;
const scope = { attempt: 1, rootSessionId: sessionId, runId: "r1", sessionId };
const child = { ...scope, sessionId: `${sessionId}.child` };

type Handler = (event: unknown, ctx: unknown) => Promise<void>;
const handlers = instrumentation.events as unknown as Record<string, Handler>;

/** A state slot like eve's: one per call, written by `requested`, read by `settled`. */
const slot = () => {
  let value: unknown;
  return {
    state: {
      get: () => value,
      set: (v: unknown) => {
        value = v;
      },
    },
  };
};

run("factory-console ingest, end to end", () => {
  test("rejects an unsigned and a badly signed request", async () => {
    const url = `${base}/api/ingest/events`;
    const body = JSON.stringify({ events: [] });
    const ts = String(Date.now());
    const unsigned = await fetch(url, { body, method: "POST" });
    expect(unsigned.status).toBe(401);
    const bad = await fetch(url, {
      body,
      headers: {
        "x-signature": signIngest("wrong", ts, body),
        "x-timestamp": ts,
      },
      method: "POST",
    });
    expect(bad.status).toBe(401);
    const good = await fetch(url, {
      body,
      headers: {
        "x-signature": signIngest(secret, ts, body),
        "x-timestamp": ts,
      },
      method: "POST",
    });
    expect(good.status).toBe(200);
  });

  test("a session's lifecycle reaches the console", async () => {
    vi.stubEnv("CONSOLE_INGEST_URL", `${base}/api/ingest/events`);
    vi.stubEnv("CONSOLE_INGEST_SECRET", secret);
    const fail = vi.spyOn(console, "warn");

    await handlers["session.started"](
      {
        channelKind: "intake",
        idempotencyKey: `${sessionId}:start`,
        rootSessionId: sessionId,
        sessionId,
        title: "E2E: fix the login redirect",
        type: "session.started",
      },
      slot()
    );

    const analyst = slot();
    await handlers["call.requested"](
      {
        callId: "c1",
        idempotencyKey: `${sessionId}:c1`,
        scope,
        toolName: "run_analyst",
        type: "call.requested",
      },
      analyst
    );
    // A subagent's own call must not appear.
    await handlers["call.requested"](
      {
        callId: "c2",
        idempotencyKey: `${sessionId}:c2`,
        scope: child,
        toolName: "run_analyst",
        type: "call.requested",
      },
      slot()
    );
    await handlers["model.call.settled"](
      {
        idempotencyKey: `${sessionId}:m1`,
        outcome: "completed",
        scope: child,
        type: "model.call.settled",
        usage: { costUsd: 0.4 },
      },
      slot()
    );
    await handlers["call.settled"](
      {
        idempotencyKey: `${sessionId}:c1s`,
        outcome: "completed",
        scope,
        type: "call.settled",
      },
      analyst
    );
    await handlers["interaction.opened"](
      {
        call: { callId: "c9", name: "mark_pr_ready" },
        idempotencyKey: `${sessionId}:i1`,
        interactionId: "i1",
        kind: "approval",
        request: { prompt: "Mark the PR ready for review?" },
        scope,
        type: "interaction.opened",
      },
      slot()
    );
    // Replay of an already delivered event: the console must drop it.
    await handlers["model.call.settled"](
      {
        idempotencyKey: `${sessionId}:m1`,
        outcome: "completed",
        scope: child,
        type: "model.call.settled",
        usage: { costUsd: 0.4 },
      },
      slot()
    );

    expect(fail).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });
});
