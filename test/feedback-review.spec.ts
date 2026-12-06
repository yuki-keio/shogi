// SPDX-License-Identifier: GPL-3.0-only

// 届いた意見の審査：判定ごとの通知、失敗したときの扱い、廃棄した投稿を残すこと、要注意の人の扱い。
// Claude API と Discord は作り物に置き換える（本物は呼ばない）。

import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { reviewAndNotify } from "../src/worker/index";

const DISCORD_URL = "https://discord.test/webhook";
const testEnv = { ...env, ANTHROPIC_API_KEY: "test-key", DISCORD_WEBHOOK_URL: DISCORD_URL };

type ApiAnswer = () => Promise<Response>;

const answer = (verdict: string, summary = "", stop_reason = "end_turn"): ApiAnswer => async () =>
  Response.json({
    stop_reason,
    content: [{ type: "text", text: JSON.stringify({ verdict, reason: "理由", summary }) }],
  });

function stubNetwork(apiAnswer: ApiAnswer) {
  const apiRequests: Array<{ headers: Headers; body: { messages: Array<{ content: string }> } }> = [];
  const notified: Array<{ title: string; description: string }> = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body));
    if (url === DISCORD_URL) {
      notified.push(body.embeds[0]);
      return new Response(null, { status: 204 });
    }
    apiRequests.push({ headers: new Headers(init?.headers), body });
    return apiAnswer();
  });
  return { apiRequests, notified };
}

async function insertPost(
  message: string,
  { createdAt, reporter = null, verdict = null, summary = null }: {
    createdAt?: string;
    reporter?: string | null;
    verdict?: string | null;
    summary?: string | null;
  } = {},
): Promise<number> {
  const result = await env.DB
    .prepare(
      `INSERT INTO feedback (message, created_at, reporter, review_verdict, review_summary)
       VALUES (?1, COALESCE(?2, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), ?3, ?4, ?5)`,
    )
    .bind(message, createdAt ?? null, reporter, verdict, summary)
    .run();
  return result.meta.last_row_id;
}

const savedRow = (id: number) =>
  env.DB.prepare("SELECT review_verdict, review_reason, review_summary FROM feedback WHERE id = ?1")
    .bind(id)
    .first<{ review_verdict: string | null; review_reason: string | null; review_summary: string | null }>();

// 全テスト共通の通知の見出し（判定のない通知と比べるために、鍵なしで一度送って取る）
async function plainTitle(): Promise<string> {
  const { notified } = stubNetwork(answer("pass"));
  await reviewAndNotify({ ...testEnv, ANTHROPIC_API_KEY: "" }, 0, "x", null, "");
  return notified[0].title;
}

describe("reviewAndNotify", () => {
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM feedback").run();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("notifies the original text when the post passes", async () => {
    const title = await plainTitle();
    const id = await insertPost("架空の不具合の報告");
    const { notified } = stubNetwork(answer("pass"));
    await reviewAndNotify(testEnv, id, "架空の不具合の報告", null, "");
    expect(notified).toEqual([expect.objectContaining({ title, description: "架空の不具合の報告" })]);
    expect((await savedRow(id))?.review_verdict).toBe("pass");
  });

  it("notifies only the summary, marked with the post number, when it is summarized", async () => {
    const title = await plainTitle();
    const id = await insertPost("架空の暴言まじりの要望");
    const { notified } = stubNetwork(answer("summary", "架空の要望の要約"));
    await reviewAndNotify(testEnv, id, "架空の暴言まじりの要望", null, "");
    expect(notified).toHaveLength(1);
    expect(notified[0].description).toBe("架空の要望の要約");
    expect(notified[0].title).not.toBe(title);
    expect(notified[0].title).toContain(`#${id}`);
    expect(await savedRow(id)).toMatchObject({ review_verdict: "summary", review_summary: "架空の要望の要約" });
  });

  it("does not notify a discarded post but keeps it recorded", async () => {
    const id = await insertPost("架空の暴言");
    const { notified } = stubNetwork(answer("discard"));
    await reviewAndNotify(testEnv, id, "架空の暴言", null, "");
    expect(notified).toHaveLength(0);
    expect((await savedRow(id))?.review_verdict).toBe("discard");
  });

  it.each([
    ["the API returns an error", async () => new Response("{}", { status: 500 }), "http_500"],
    [
      "the request times out",
      async () => {
        throw new DOMException("timed out", "TimeoutError");
      },
      "timeout",
    ],
    [
      "the network fails",
      async () => {
        throw new TypeError("network");
      },
      "network",
    ],
    ["the answer is refused", answer("pass", "", "refusal"), "stop_refusal"],
    ["the answer has an unknown verdict", answer("other"), "unreadable"],
    ["a summary comes back empty", answer("summary", "  "), "unreadable"],
    ["the answer is not JSON", async () => new Response("not json"), "bad_json"],
    ["the answer body is null", async () => Response.json(null), "stop_undefined"],
  ] as Array<[string, ApiAnswer, string]>)("notifies the original text as unreviewed when %s", async (_name, api, reason) => {
    const title = await plainTitle();
    const id = await insertPost("架空の投稿");
    const { notified } = stubNetwork(api);
    await reviewAndNotify(testEnv, id, "架空の投稿", null, "");
    expect(notified).toHaveLength(1);
    expect(notified[0].description).toBe("架空の投稿");
    expect(notified[0].title).not.toBe(title);
    expect(await savedRow(id)).toMatchObject({ review_verdict: "unreviewed", review_reason: reason });
  });

  it("skips the review and notifies as before when there is no API key", async () => {
    const title = await plainTitle();
    const id = await insertPost("架空の投稿");
    const { apiRequests, notified } = stubNetwork(answer("discard"));
    await reviewAndNotify({ ...testEnv, ANTHROPIC_API_KEY: undefined }, id, "架空の投稿", null, "");
    expect(apiRequests).toHaveLength(0);
    expect(notified).toEqual([expect.objectContaining({ title, description: "架空の投稿" })]);
    expect((await savedRow(id))?.review_verdict).toBeNull();
  });

  it("sends the API only the message, not the attached details", async () => {
    const id = await insertPost("架空の投稿");
    const { apiRequests } = stubNetwork(answer("pass"));
    await reviewAndNotify(testEnv, id, "架空の投稿", '["online"]', "id:abcd1234 / mode:online");
    expect(apiRequests).toHaveLength(1);
    expect(apiRequests[0].headers.get("Authorization")).toBe("Bearer test-key");
    const sent = JSON.stringify(apiRequests[0].body.messages);
    expect(sent).toContain("架空の投稿");
    expect(sent).not.toContain("abcd1234");
    expect(sent).not.toContain("online");
  });

  it("keeps discarded posts, however old", async () => {
    const oldDiscarded = await insertPost("古い廃棄", { createdAt: "2020-01-01T00:00:00.000Z", verdict: "discard" });
    const id = await insertPost("架空の投稿");
    stubNetwork(answer("discard"));
    await reviewAndNotify(testEnv, id, "架空の投稿", null, "");
    const { results } = await env.DB.prepare("SELECT id FROM feedback ORDER BY id").all<{ id: number }>();
    expect(results.map((r) => r.id)).toEqual([oldDiscarded, id]);
  });

  // DB の書き込みだけが失敗・停止する DB（審査の前の読み出しは呼ばれない前提：投稿者 ID なし）
  const dbWithSave = (run: () => Promise<unknown>) =>
    ({ ...testEnv, DB: { prepare: () => ({ bind: () => ({ run }) }) } }) as unknown as typeof testEnv;

  it("still notifies when the verdict cannot be saved", async () => {
    const { notified } = stubNetwork(answer("pass"));
    await reviewAndNotify(dbWithSave(() => Promise.reject(new Error("db down"))), 1, "架空の投稿", null, "");
    expect(notified).toHaveLength(1);
  });

  it("notifies before saving, so a stuck save cannot hold the notification back", async () => {
    const { notified } = stubNetwork(answer("pass"));
    void reviewAndNotify(dbWithSave(() => new Promise(() => {})), 1, "架空の投稿", null, "");
    await vi.waitFor(() => expect(notified).toHaveLength(1));
  });
});

describe("reviewAndNotify for a reporter with stopped posts", () => {
  const WATCHED = "0f0f0f0f";
  const sentText = (apiRequests: Array<{ body: { messages: Array<{ content: string }> } }>) =>
    JSON.stringify(apiRequests[0].body.messages);

  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM feedback").run();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends the original text of what was delivered before, once two posts have been stopped", async () => {
    await insertPost("架空の苦情の原文", { reporter: WATCHED, verdict: "pass" });
    await insertPost("架空の罵倒まじりの原文", { reporter: WATCHED, verdict: "summary", summary: "架空の要約" });
    await insertPost("架空の審査導入前の原文", { reporter: WATCHED });
    await insertPost("架空の止めた投稿その1", { createdAt: "2020-01-01T00:00:00.000Z", reporter: WATCHED, verdict: "discard" });
    await insertPost("架空の止めた投稿その2", { reporter: WATCHED, verdict: "discard" });
    await insertPost("架空の別の人の投稿", { reporter: "a1a1a1a1", verdict: "pass" });
    const id = await insertPost("架空の新しい投稿", { reporter: WATCHED });
    const { apiRequests } = stubNetwork(answer("discard"));
    await reviewAndNotify(testEnv, id, "架空の新しい投稿", null, "", WATCHED);
    const sent = sentText(apiRequests);
    // 今の投稿は審査する意見として1回だけ（前に届けた文に入れると、自分の繰り返しとして止まる）
    expect(sent.split("架空の新しい投稿")).toHaveLength(2);
    expect(sent).toContain("架空の苦情の原文");
    // 要約して届けたものも、審査には原文で渡す
    expect(sent).toContain("架空の罵倒まじりの原文");
    expect(sent).not.toContain("架空の要約");
    expect(sent).toContain("架空の審査導入前の原文");
    expect(sent).not.toContain("架空の止めた投稿");
    expect(sent).not.toContain("架空の別の人の投稿");
    expect(sent).not.toContain(WATCHED);
  });

  it("reviews as anyone else while only one post has been stopped", async () => {
    await insertPost("架空の苦情の原文", { reporter: WATCHED, verdict: "pass" });
    await insertPost("架空の止めた投稿", { reporter: WATCHED, verdict: "discard" });
    // 別の人の止めた投稿は数えない
    await insertPost("架空の別の人の止めた投稿その1", { reporter: "a1a1a1a1", verdict: "discard" });
    await insertPost("架空の別の人の止めた投稿その2", { reporter: "a1a1a1a1", verdict: "discard" });
    const id = await insertPost("架空の新しい投稿", { reporter: WATCHED });
    const { apiRequests: watchedRequests } = stubNetwork(answer("pass"));
    await reviewAndNotify(testEnv, id, "架空の新しい投稿", null, "", WATCHED);
    const { apiRequests: plainRequests } = stubNetwork(answer("pass"));
    await reviewAndNotify(testEnv, id, "架空の新しい投稿", null, "");
    expect(sentText(watchedRequests)).toBe(sentText(plainRequests));
  });

  it("counts the stopped posts of the reporter as watched once this post is stopped too", async () => {
    await insertPost("架空の止めた投稿", { reporter: WATCHED, verdict: "discard" });
    const first = await insertPost("架空の投稿その1", { reporter: WATCHED });
    stubNetwork(answer("discard"));
    await reviewAndNotify(testEnv, first, "架空の投稿その1", null, "", WATCHED);
    await insertPost("架空の苦情の原文", { reporter: WATCHED, verdict: "pass" });
    const second = await insertPost("架空の投稿その2", { reporter: WATCHED });
    const { apiRequests } = stubNetwork(answer("pass"));
    await reviewAndNotify(testEnv, second, "架空の投稿その2", null, "", WATCHED);
    expect(sentText(apiRequests)).toContain("架空の苦情の原文");
  });

  it("still reviews and notifies when the lookup fails", async () => {
    const { apiRequests, notified } = stubNetwork(answer("pass"));
    const brokenDb = {
      ...testEnv,
      DB: {
        batch: () => Promise.reject(new Error("db down")),
        prepare: () => ({ bind: () => ({ run: async () => ({}) }) }),
      },
    } as unknown as typeof testEnv;
    await reviewAndNotify(brokenDb, 1, "架空の投稿", null, "", WATCHED);
    expect(apiRequests).toHaveLength(1);
    expect(notified).toHaveLength(1);
  });
});

describe("POST /api/feedback", () => {
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM feedback").run();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("answers without waiting for the review, then saves the verdict on the new post", async () => {
    let finishReview!: () => void;
    const reviewFinished = new Promise<void>((resolve) => {
      finishReview = resolve;
    });
    const { apiRequests, notified } = stubNetwork(async () => {
      await reviewFinished;
      return answer("discard")();
    });
    const ctx = createExecutionContext();
    const request = new Request("https://example.com/api/feedback", {
      method: "POST",
      headers: { "CF-Connecting-IP": "10.77.0.1", "Content-Type": "application/json" },
      body: JSON.stringify({ message: "架空の投稿" }),
    });
    const response = await Promise.race([
      worker.fetch(request, testEnv, ctx),
      new Promise<"waited">((resolve) => setTimeout(() => resolve("waited"), 300)),
    ]);
    expect(response).not.toBe("waited");
    finishReview();
    await waitOnExecutionContext(ctx);
    expect(apiRequests).toHaveLength(1);
    expect(notified).toHaveLength(0);
    const row = await env.DB.prepare("SELECT review_verdict FROM feedback WHERE message = ?1")
      .bind("架空の投稿")
      .first<{ review_verdict: string }>();
    expect(row?.review_verdict).toBe("discard");
  });

  it("reviews a post from a reporter with stopped posts as watched", async () => {
    const reporter = "0e0e0e0e";
    await insertPost("架空の苦情の原文", { reporter, verdict: "pass" });
    await insertPost("架空の止めた投稿その1", { reporter, verdict: "discard" });
    await insertPost("架空の止めた投稿その2", { reporter, verdict: "discard" });
    const { apiRequests } = stubNetwork(answer("pass"));
    const ctx = createExecutionContext();
    const request = new Request("https://example.com/api/feedback", {
      method: "POST",
      headers: { "CF-Connecting-IP": "10.77.0.2", "Content-Type": "application/json" },
      body: JSON.stringify({ message: "架空の投稿", context: { reporter } }),
    });
    await worker.fetch(request, testEnv, ctx);
    await waitOnExecutionContext(ctx);
    expect(JSON.stringify(apiRequests[0].body.messages)).toContain("架空の苦情の原文");
  });
});
