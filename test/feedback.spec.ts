// SPDX-License-Identifier: GPL-3.0-only

// POST /api/feedback: validation, honeypot, rate limiting, D1 persistence.

import { env, SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { summarizeFeedbackMeta } from "../src/worker/index";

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

  // DISCORD_WEBHOOK_URL is unset in tests, so the success cases above also
  // prove the endpoint works without the optional notification secret.
});

// 🔴 Discordの要約は「保存用に切り詰める前のJSON」から作る決まり。
// 逆にすると JSON.parse が失敗して、通知の「状況（自動）」欄がまるごと消える。
describe("summarizeFeedbackMeta", () => {
  const bigMeta = (extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      reporter: "a1b2c3d4",
      mode: "ai",
      build: "shogi.abcdef12.js",
      ai: { difficulty: "medium" },
      game: { moveCount: 214 },
      errors: [{ source: "page", message: "x".repeat(5000), secondsAgo: 3 }],
      ...extra,
    });

  it("summarizes a meta that is longer than the storage limit", () => {
    const json = bigMeta();
    expect(json.length).toBeGreaterThan(4000);

    const summary = summarizeFeedbackMeta(json);
    expect(summary).toContain("id:a1b2c3d4");
    expect(summary).toContain("mode:ai");
    expect(summary).toContain("難易度:medium");
    expect(summary).toContain("214手");
    expect(summary).toContain("⚠️JSエラー1件");
    // 保存されるほうは切れている、という目印
    expect(summary).toContain("⚠️保存は途中まで");
  });

  it("returns nothing once the meta has been truncated (why the order matters)", () => {
    expect(summarizeFeedbackMeta(bigMeta().slice(0, 4000))).toBe("");
  });

  it("reports that the kifu was cut down to its tail", () => {
    expect(summarizeFeedbackMeta(JSON.stringify({ mode: "ai", movesTotal: 214 })))
      .toContain("棋譜は末尾のみ（全214手）");
  });

  it("says nothing about the kifu when the whole game fits", () => {
    expect(summarizeFeedbackMeta(JSON.stringify({ mode: "ai", moves: "7g7f 3c3d" })))
      .not.toContain("棋譜");
  });

  it("shows which page of the records and technique pages it came from", () => {
    const summary = summarizeFeedbackMeta(JSON.stringify({ mode: "article", page: "/waza/bogin/", from: "article" }));
    expect(summary).toContain("page:/waza/bogin/");
    expect(summary).toContain("from:article");
  });

  it("shows the last online trouble, even when sent from another page", () => {
    const summary = summarizeFeedbackMeta(JSON.stringify({
      mode: "pvp",
      onlineIssue: { kind: "join_failed", code: "game_over", minutesAgo: 12 },
    }));
    expect(summary).toContain("join_failed");
    expect(summary).toContain("game_over");
  });

  it("skips a malformed online trouble", () => {
    const summary = summarizeFeedbackMeta(JSON.stringify({ mode: "pvp", onlineIssue: { kind: 1 } }));
    expect(summary).toBe("mode:pvp");
  });

  it("ignores a null meta", () => {
    expect(summarizeFeedbackMeta(null)).toBe("");
  });
});
