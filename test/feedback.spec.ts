// SPDX-License-Identifier: GPL-3.0-only

// POST /api/feedback: validation, honeypot, rate limiting, D1 persistence, notification.

import { createExecutionContext, env, SELF, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/worker/index";

type FeedbackResult = {
  ok: boolean;
  error?: { code: string; message: string };
};

// Each test gets its own IP so tests never trip the per-IP rate limit
// (the limiter map is per-isolate and shared across tests in this file).
let nextTestIp = 1;

function uniqueIp(): string {
  nextTestIp += 1;
  return `10.8.${Math.floor(nextTestIp / 256)}.${nextTestIp % 256}`;
}

async function postFeedback(
  body: unknown,
  { ip = uniqueIp(), raw = false }: { ip?: string; raw?: boolean } = {},
) {
  const res = await SELF.fetch("https://example.com/api/feedback", {
    method: "POST",
    headers: {
      "CF-Connecting-IP": ip,
      "Content-Type": "application/json",
      "User-Agent": "vitest-agent",
    },
    body: raw ? (body as string) : JSON.stringify(body),
  });
  const json = (await res.json()) as FeedbackResult;
  return { res, json };
}

async function countRows(): Promise<number> {
  const { results } = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM feedback",
  ).all<{ n: number }>();
  return results[0].n;
}

describe("POST /api/feedback", () => {
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM feedback").run();
  });

  it("stores valid feedback in D1", async () => {
    const { res, json } = await postFeedback({ message: "  盤面が見やすくて良いです  " });
    expect(res.status).toBe(200);
    expect(json.ok).toBe(true);

    const { results } = await env.DB.prepare(
      "SELECT message, ua, created_at, modes, meta FROM feedback",
    ).all<{
      message: string;
      ua: string;
      created_at: string;
      modes: string | null;
      meta: string | null;
    }>();
    expect(results).toHaveLength(1);
    expect(results[0].message).toBe("盤面が見やすくて良いです"); // trimmed
    expect(results[0].ua).toBe("vitest-agent");
    expect(results[0].created_at).toBeTruthy();
    // Old-style bodies (no modes/context) keep the new columns NULL.
    expect(results[0].modes).toBeNull();
    expect(results[0].meta).toBeNull();
  });

  it("stores selected modes and diagnostic context", async () => {
    const context = {
      mode: "ai",
      build: "shogi.abc123.js",
      game: { moveCount: 24, gameOver: false },
      errors: [{ source: "ai-worker", message: "boom", secondsAgo: 12 }],
    };
    const { res } = await postFeedback({
      message: "駒が動かなくなりました",
      modes: ["ai", "tsume"],
      context,
    });
    expect(res.status).toBe(200);

    const { results } = await env.DB.prepare(
      "SELECT modes, meta FROM feedback",
    ).all<{ modes: string | null; meta: string | null }>();
    expect(results).toHaveLength(1);
    expect(JSON.parse(results[0].modes!)).toEqual(["ai", "tsume"]);
    expect(JSON.parse(results[0].meta!)).toEqual(context);
  });

  it("drops unknown mode values and stores NULL when none remain", async () => {
    await postFeedback({
      message: "モード検証1",
      modes: ["ai", "hack", 42, "ai"],
    });
    await postFeedback({ message: "モード検証2", modes: ["nonsense"] });

    const { results } = await env.DB.prepare(
      "SELECT message, modes FROM feedback ORDER BY id",
    ).all<{ message: string; modes: string | null }>();
    expect(JSON.parse(results[0].modes!)).toEqual(["ai"]); // filtered + deduped
    expect(results[1].modes).toBeNull();
  });

  it("tolerates malformed modes/context without failing the submission", async () => {
    const { res } = await postFeedback({
      message: "型がおかしい送信",
      modes: "ai", // not an array
      context: ["not", "an", "object"],
    });
    expect(res.status).toBe(200);

    const { results } = await env.DB.prepare(
      "SELECT modes, meta FROM feedback",
    ).all<{ modes: string | null; meta: string | null }>();
    expect(results[0].modes).toBeNull();
    expect(results[0].meta).toBeNull();
  });

  it("truncates an oversized context instead of rejecting it", async () => {
    const { res } = await postFeedback({
      message: "巨大なコンテキスト",
      context: { huge: "x".repeat(10_000) },
    });
    expect(res.status).toBe(200);

    const { results } = await env.DB.prepare(
      "SELECT meta FROM feedback",
    ).all<{ meta: string | null }>();
    expect(results[0].meta).toHaveLength(4000);
  });

  it("stores the reporter id in its own column, and only when it is well-formed", async () => {
    await postFeedback({ message: "IDつき", context: { reporter: "a1b2c3d4", mode: "ai" } });
    await postFeedback({ message: "形の違うID", context: { reporter: "A1B2C3D4XYZ" } });
    await postFeedback({ message: "IDなし" });

    const { results } = await env.DB.prepare(
      "SELECT message, reporter FROM feedback ORDER BY id",
    ).all<{ message: string; reporter: string | null }>();
    expect(results).toEqual([
      { message: "IDつき", reporter: "a1b2c3d4" },
      { message: "形の違うID", reporter: null },
      { message: "IDなし", reporter: null },
    ]);
  });

  it("rejects a missing message", async () => {
    const { res, json } = await postFeedback({});
    expect(res.status).toBe(400);
    expect(json.error?.code).toBe("bad_request");
    expect(await countRows()).toBe(0);
  });

  it("rejects an empty / whitespace-only message", async () => {
    const { res } = await postFeedback({ message: "   " });
    expect(res.status).toBe(400);
    expect(await countRows()).toBe(0);
  });

  it("rejects a message longer than 2000 chars", async () => {
    const { res } = await postFeedback({ message: "あ".repeat(2001) });
    expect(res.status).toBe(400);
    expect(await countRows()).toBe(0);
  });

  it("accepts a message of exactly 2000 chars", async () => {
    const { res } = await postFeedback({ message: "あ".repeat(2000) });
    expect(res.status).toBe(200);
    expect(await countRows()).toBe(1);
  });

  it("rejects an oversized body before parsing", async () => {
    const { res, json } = await postFeedback({ message: "あ".repeat(65_000) });
    expect(res.status).toBe(413);
    expect(json.error?.code).toBe("payload_too_large");
    expect(await countRows()).toBe(0);
  });

  it("rejects a non-JSON body", async () => {
    const { res, json } = await postFeedback("not json", { raw: true });
    expect(res.status).toBe(400);
    expect(json.error?.code).toBe("bad_json");
  });

  it("rejects GET", async () => {
    const res = await SELF.fetch("https://example.com/api/feedback");
    expect(res.status).toBe(405);
  });

  it("returns a fake success for honeypot submissions without storing", async () => {
    const { res, json } = await postFeedback({
      message: "spam message",
      website: "https://spam.example.com",
    });
    expect(res.status).toBe(200);
    expect(json.ok).toBe(true);
    expect(await countRows()).toBe(0);
  });

  it("rate limits the 6th submission from the same IP", async () => {
    const ip = uniqueIp();
    for (let i = 0; i < 5; i++) {
      const { res } = await postFeedback({ message: `feedback ${i}` }, { ip });
      expect(res.status).toBe(200);
    }
    const { res, json } = await postFeedback({ message: "one too many" }, { ip });
    expect(res.status).toBe(429);
    expect(json.error?.code).toBe("rate_limited");
    expect(await countRows()).toBe(5);
  });
});

// 届いたことの知らせ。送り先はすべて作り物に置き換える（本物は呼ばない）。
describe("POST /api/feedback notification", () => {
  const ORCA_URL = "https://orca.test/hooks/secret-path";
  // Discord と Claude API の設定が残っていても、そちらへは送らないことも確かめる
  const testEnv = {
    ...env,
    FEEDBACK_ORCA_WEBHOOK_URL: ORCA_URL,
    DISCORD_WEBHOOK_URL: "https://discord.test/webhook",
    ANTHROPIC_API_KEY: "test-key",
  };

  function stubNetwork(answer: (init?: RequestInit) => Promise<Response>) {
    const sent: Array<{ url: string; method?: string; body: unknown }> = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push({ url: String(input), method: init?.method, body: JSON.parse(String(init?.body)) });
      return answer(init);
    });
    return sent;
  }
  const ok = async () => new Response(null, { status: 202 });

  const submit = (body: unknown, submitEnv: typeof testEnv, ctx: ExecutionContext) =>
    worker.fetch(
      new Request("https://example.com/api/feedback", {
        method: "POST",
        headers: { "CF-Connecting-IP": uniqueIp(), "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
      submitEnv,
      ctx,
    );

  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM feedback").run();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("sends only the site name and the post id, and nothing to Discord or the Claude API", async () => {
    const sent = stubNetwork(ok);
    const ctx = createExecutionContext();
    const res = await submit(
      { message: "架空の投稿", modes: ["online"], context: { reporter: "a1b2c3d4", mode: "online" } },
      testEnv,
      ctx,
    );
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(200);
    const row = await env.DB.prepare("SELECT id FROM feedback").first<{ id: number }>();
    expect(sent).toEqual([{ url: ORCA_URL, method: "POST", body: { site: "shogi", id: row!.id } }]);
  });

  it.each([undefined, ""])("sends nothing when the URL is %j, and still stores the post", async (url) => {
    const sent = stubNetwork(ok);
    const ctx = createExecutionContext();
    const res = await submit(
      { message: "架空の投稿" },
      { ...testEnv, FEEDBACK_ORCA_WEBHOOK_URL: url } as typeof testEnv,
      ctx,
    );
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(200);
    expect(await countRows()).toBe(1);
    expect(sent).toHaveLength(0);
  });

  it("sends nothing for posts that are not stored", async () => {
    const sent = stubNetwork(ok);
    const ctx = createExecutionContext();
    await submit({ message: "spam", website: "https://spam.example.com" }, testEnv, ctx);
    await submit({ message: "" }, testEnv, ctx);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const brokenDb = { prepare: () => ({ bind: () => ({ run: () => Promise.reject(new Error("db down")) }) }) };
    const res = await submit({ message: "架空の投稿" }, { ...testEnv, DB: brokenDb as unknown as D1Database }, ctx);
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(500);
    expect(sent).toHaveLength(0);
  });

  it.each([
    ["the webhook returns an error", async () => new Response("no", { status: 410 }), "410"],
    [
      "the network fails",
      async () => {
        throw new TypeError(`Fetch API cannot load: ${ORCA_URL}`);
      },
      "TypeError",
    ],
  ])("still succeeds when %s, and logs the reason without the URL", async (_name, answer, reason) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    stubNetwork(answer);
    const ctx = createExecutionContext();
    const res = await submit({ message: "架空の投稿" }, testEnv, ctx);
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(200);
    expect(((await res.json()) as FeedbackResult).ok).toBe(true);
    expect(await countRows()).toBe(1);
    expect(log).toHaveBeenCalledTimes(1);
    const logged = log.mock.calls[0].map(String).join(" ");
    expect(logged).toContain(reason);
    expect(logged).not.toContain("orca.test");
    expect(logged).not.toContain("secret-path");
  });

  it("answers without waiting for the webhook, and gives up on one that never replies", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    // 時間切れの合図は手で出す（本当に5秒待たないため）
    const timer = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timer.signal);
    const signals: Array<AbortSignal | null | undefined> = [];
    stubNetwork((init) => {
      signals.push(init?.signal);
      return new Promise((_, reject) => {
        timer.signal.addEventListener("abort", () => reject(timer.signal.reason));
      });
    });
    const ctx = createExecutionContext();
    const res = await submit({ message: "架空の投稿" }, testEnv, ctx);
    const loggedBeforeTimeout = log.mock.calls.length;
    // 確認が失敗しても送信が残ったままにならないよう、先に終わらせてから比べる
    timer.abort(new DOMException("timed out", "TimeoutError"));
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(200);
    expect(loggedBeforeTimeout).toBe(0);
    expect(timeout).toHaveBeenCalledWith(5000);
    expect(signals).toEqual([timer.signal]);
    expect(log.mock.calls[0].map(String).join(" ")).toContain("TimeoutError");
  });
});
