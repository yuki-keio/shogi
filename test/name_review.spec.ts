// SPDX-License-Identifier: GPL-3.0-only

// 表示名の審査。Claude と Discord は作り物に置き換える（本物は呼ばない）。

import { createExecutionContext, createScheduledController, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/worker/index";
import {
  checkName, clientNetwork, isNameShown, pruneNameReview, resolveDisplayName,
} from "../src/worker/name_review";
import { randomName } from "../src/nickname/words";
import type { Env } from "../src/worker/env";

const CLAUDE_URL = "https://api.anthropic.com/v1/messages";
const DISCORD_URL = "https://discord.test/webhook";
const IP = "203.0.113.7";
const SONNET = "claude-sonnet-5-5";
const OPUS = "claude-opus-5-5";
const NOON = Date.parse("2027-01-10T12:00:00+09:00");
const testEnv = { ...env, ANTHROPIC_API_KEY: "test-key", DISCORD_WEBHOOK_URL: DISCORD_URL } as unknown as Env;

type Call = { model: string; content: string; headers: Headers; body: Record<string, any> };
type Reply = "ALLOW" | "HIDE" | (() => Response | Promise<Response>);

function answer(verdict: string, category = verdict === "HIDE" ? "sexual" : "none"): Response {
  return Response.json({
    stop_reason: "end_turn",
    content: [{ type: "text", text: JSON.stringify({ verdict, category }) }],
  });
}

/** モデルごとの返答を決めておく。呼ばれた中身と、Discord に送った文を返す */
function stubNetwork(replies: { sonnet?: Reply; opus?: Reply } = {}) {
  const calls: Call[] = [];
  const discord: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === DISCORD_URL) {
      discord.push(JSON.parse(String(init?.body)).embeds[0].description);
      return new Response(null, { status: 204 });
    }
    expect(url).toBe(CLAUDE_URL);
    const body = JSON.parse(String(init?.body));
    calls.push({ model: body.model, content: body.messages[0].content, headers: new Headers(init?.headers), body });
    const reply = body.model === SONNET ? replies.sonnet : replies.opus;
    if (reply === undefined) throw new Error(`想定していない呼び出し: ${body.model}`);
    return typeof reply === "function" ? reply() : answer(reply);
  });
  return { calls, discord, models: () => calls.map((call) => call.model) };
}

async function enable(overrides: Record<string, number | string> = {}) {
  const c = {
    enabled: 1, prompt: "指示文", retry_hint: "補足<rejected>{R}</rejected>", prompt_version: "v1",
    limit_check: 350, limit_match: 100, limit_second: 40, limit_client: 30, ...overrides,
  };
  await env.DB
    .prepare(
      `INSERT INTO name_review_config
         (id, enabled, prompt, retry_hint, prompt_version, limit_check, limit_match, limit_second, limit_client)
       VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
    )
    .bind(c.enabled, c.prompt, c.retry_hint, c.prompt_version, c.limit_check, c.limit_match, c.limit_second, c.limit_client)
    .run();
}

async function seed(name: string, verdict: "allow" | "hide", confirmed = 1, decidedBy = "staff") {
  await env.DB
    .prepare(
      `INSERT INTO name_review (name, sample, verdict, confirmed, category, decided_by, prompt_version, created_at)
       VALUES (?1, ?2, ?3, ?4, NULL, ?5, NULL, 0)`,
    )
    .bind(name.toLowerCase(), name, verdict, confirmed, decidedBy)
    .run();
}

const saved = (name: string) =>
  env.DB.prepare("SELECT * FROM name_review WHERE name = ?1").bind(name).first<Record<string, unknown>>();
const retries = async () =>
  (await env.DB.prepare("SELECT * FROM name_review_retry ORDER BY id").all<Record<string, unknown>>()).results;
const count = (kind: string) =>
  env.DB.prepare("SELECT n FROM name_review_daily WHERE kind = ?1 ORDER BY day DESC").bind(kind).first<number>("n");

/** 名前を決めたときの確認。返事の後に続く審査が終わるまで待ってから返す */
async function check(name: string, { rejected = [] as unknown, ip = IP, e = testEnv } = {}) {
  const ctx = createExecutionContext();
  const result = await checkName(e, ctx, name, rejected, ip, Date.now() + 8000);
  await waitOnExecutionContext(ctx);
  return result;
}

/** 対局に入るときの名前 */
async function enter(name: string, { ip = IP, e = testEnv } = {}) {
  const ctx = createExecutionContext();
  const result = await resolveDisplayName(e, ctx, name, ip);
  await waitOnExecutionContext(ctx);
  return result;
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("名前を決めたとき", () => {
  it("「表示」は Sonnet だけで確定し、2回目からは呼ばない", async () => {
    await enable();
    const net = stubNetwork({ sonnet: "ALLOW" });
    expect(await check("Yuki_7")).toEqual({ ok: true });
    expect(net.models()).toEqual([SONNET]);
    expect(await saved("yuki_7")).toMatchObject({
      sample: "Yuki_7", verdict: "allow", confirmed: 1, category: null, decided_by: SONNET, prompt_version: "v1",
    });
    expect(await check("YUKI_7")).toEqual({ ok: true });
    expect(net.calls).toHaveLength(1);
  });

  it("「隠す」は Opus が確認し、その結果で確定する", async () => {
    await enable();
    const net = stubNetwork({ sonnet: "HIDE", opus: "HIDE" });
    expect(await check("badword")).toEqual({ ok: false });
    expect(net.models()).toEqual([SONNET, OPUS]);
    expect(await saved("badword")).toMatchObject({ verdict: "hide", confirmed: 1, category: "sexual", decided_by: OPUS });

    const flipped = stubNetwork({ sonnet: "HIDE", opus: "ALLOW" });
    expect(await check("goodword")).toEqual({ ok: true });
    expect(flipped.models()).toEqual([SONNET, OPUS]);
    expect(await saved("goodword")).toMatchObject({ verdict: "allow", confirmed: 1, category: null, decided_by: OPUS });
  });

  it("送る中身は、名前を囲んだ文と、モデルごとの設定", async () => {
    await enable();
    const net = stubNetwork({ sonnet: "HIDE", opus: "ALLOW" });
    await check("Taro");
    const [sonnet, opus] = net.calls;
    expect(sonnet.content).toBe("<name>Taro</name>");
    expect(sonnet.headers.get("x-api-key")).toBe("test-key");
    expect(sonnet.body.thinking).toEqual({ type: "between_tools" });
    expect(sonnet.body.system[0]).toMatchObject({ text: "指示文", cache_control: { type: "ephemeral", ttl: "1h" } });
    expect(opus.content).toBe("<name>Taro</name>");
    expect(opus.body.system).toBe("指示文");
    expect(opus.body.thinking).toBeUndefined();
    expect(opus.body.output_config.format.schema.properties.verdict.enum).toEqual(["ALLOW", "HIDE"]);
  });

  it("二つ名・初期の名前・COM は審査しない", async () => {
    await enable();
    const net = stubNetwork();
    expect(await check(randomName())).toEqual({ ok: true });
    expect(await check("Player4545")).toEqual({ ok: true });
    for (const name of ["COM", "com", "Com"]) expect(await check(name)).toEqual({ ok: false });
    expect(net.calls).toHaveLength(0);

    // 小文字で始まるものは自分で入力した名前なので審査する
    const custom = stubNetwork({ sonnet: "HIDE", opus: "HIDE" });
    expect(await check("player4545")).toEqual({ ok: false });
    expect(custom.models()).toEqual([SONNET, OPUS]);
    expect(await check("Player4545")).toEqual({ ok: true });
  });

  it("失敗・途中で切れた答え・読めない答えのときは辞書で決め、何も保存しない", async () => {
    await enable();
    const broken: Array<() => Response | Promise<Response>> = [
      () => new Response("overloaded", { status: 529 }),
      () => Promise.reject(new TypeError("network error")),
      () => Response.json({ stop_reason: "max_tokens", content: [{ type: "text", text: '{"verdict":"ALLOW"' }] }),
      () => Response.json({ stop_reason: "refusal", content: [] }),
      () => Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: "はい" }] }),
      () => Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: '{"verdict":"MAYBE"}' }] }),
      () => new Response("<html>", { status: 200 }),
    ];
    for (const [i, reply] of broken.entries()) {
      stubNetwork({ sonnet: reply });
      expect(await check(`taro${i}`), `${i}`).toEqual({ ok: true });
      expect(await check(`baka${i}`), `${i}`).toEqual({ ok: false });
    }
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM name_review").first<number>("n"))).toBe(0);
    expect(await count("error")).toBe(broken.length * 2);
  });

  it("Opus の確認が失敗したら隠したままにし、次に使われたときは確認だけをする", async () => {
    await enable();
    stubNetwork({ sonnet: "HIDE", opus: () => new Response("", { status: 500 }) });
    expect(await check("hanako")).toEqual({ ok: false });
    expect(await saved("hanako")).toMatchObject({ verdict: "hide", confirmed: 0, decided_by: SONNET });

    const net = stubNetwork({ opus: "ALLOW" });
    expect(await enter("Hanako")).toBeNull(); // 今回は隠し、返事の後に確認する
    expect(net.models()).toEqual([OPUS]);
    expect(await enter("Hanako")).toBe("Hanako");
  });

  it("期限までに終わらなければ、そこまでの結果で答え、審査は続けて結果を保存する", async () => {
    await enable();
    // 返事は、期限が来て checkName が答えた後に出す
    let reply: (() => void) | undefined;
    const held = (verdict: string) => () => new Promise<Response>((r) => { reply = () => r(answer(verdict)); });
    const replyLater = async () => {
      await vi.waitUntil(() => reply, { timeout: 10_000 });
      reply!();
      reply = undefined;
    };
    stubNetwork({ sonnet: held("HIDE"), opus: "HIDE" });
    let ctx = createExecutionContext();
    // Sonnet の返事の前に期限が来たら辞書
    expect(await checkName(testEnv, ctx, "ittemita", [], IP, Date.now() + 100)).toEqual({ ok: true });
    await replyLater();
    await waitOnExecutionContext(ctx);
    expect(await saved("ittemita")).toMatchObject({ verdict: "hide", confirmed: 1 });

    // Sonnet が「隠す」とした後、確認の途中で期限が来たら使えない
    stubNetwork({ sonnet: "HIDE", opus: held("ALLOW") });
    ctx = createExecutionContext();
    expect(await checkName(testEnv, ctx, "ittemite", [], IP, Date.now() + 1500)).toEqual({ ok: false });
    await replyLater();
    await waitOnExecutionContext(ctx);
    expect(await saved("ittemite")).toMatchObject({ verdict: "allow", confirmed: 1 });
  });

  it("手で決めた判定を上書きしない", async () => {
    await enable();
    await seed("shimei", "allow");
    const net = stubNetwork();
    expect(await check("Shimei")).toEqual({ ok: true });
    expect(net.calls).toHaveLength(0);

    // 審査している間に手で決めた行が入ったら、そちらを使う
    stubNetwork({
      sonnet: async () => {
        await seed("tochu", "allow");
        return answer("HIDE");
      },
    });
    expect(await check("tochu")).toEqual({ ok: true });
    expect(await saved("tochu")).toMatchObject({ verdict: "allow", decided_by: "staff" });

    stubNetwork({
      sonnet: "HIDE",
      opus: async () => {
        await env.DB.prepare("UPDATE name_review SET verdict = 'allow', confirmed = 1, decided_by = 'staff' WHERE name = 'tochu2'").run();
        return answer("HIDE");
      },
    });
    expect(await check("tochu2")).toEqual({ ok: true });
    expect(await saved("tochu2")).toMatchObject({ verdict: "allow", decided_by: "staff" });
  });

  it("同じ名前を同時に審査しても、保存は1件で答えはそろう", async () => {
    await enable();
    let n = 0;
    stubNetwork({ sonnet: () => answer(n++ ? "HIDE" : "ALLOW"), opus: "HIDE" });
    const results = await Promise.all([check("doujini"), check("Doujini", { ip: "203.0.113.8" })]);
    expect(results).toEqual([{ ok: true }, { ok: true }]);
    expect(await saved("doujini")).toMatchObject({ verdict: "allow", confirmed: 1 });
  });

  it("止めているとき・鍵が無いとき・DB を読めないときは辞書で決める", async () => {
    const net = stubNetwork();
    // 設定の行が無い
    expect(await check("taro")).toEqual({ ok: true });
    expect(await check("baka")).toEqual({ ok: false });
    // 止めている間は、保存した判定も使わない
    await enable({ enabled: 0 });
    await seed("taro", "hide");
    expect(await check("taro")).toEqual({ ok: true });
    expect(await enter("taro")).toBe("taro");
    // 鍵が無い
    await env.DB.prepare("UPDATE name_review_config SET enabled = 1").run();
    const noKey = { ...testEnv, ANTHROPIC_API_KEY: undefined };
    expect(await check("jiro", { e: noKey })).toEqual({ ok: true });
    expect(await check("bakajiro", { e: noKey })).toEqual({ ok: false });
    expect(await check("taro", { e: noKey })).toEqual({ ok: false }); // 保存した判定は使う
    // DB が失敗する・返事をしない
    const failing = { prepare: () => ({ bind: () => ({ first: () => Promise.reject(new Error("D1")) }) }) };
    const hanging = { prepare: () => ({ bind: () => ({ first: () => new Promise(() => {}) }) }) };
    for (const DB of [failing, hanging] as unknown as D1Database[]) {
      const e = { ...testEnv, DB };
      expect(await enter("saburo", { e })).toBe("saburo");
      expect(await enter("baka", { e })).toBeNull();
      expect(await check("saburo", { e })).toEqual({ ok: true });
      expect(await isNameShown(e, "saburo")).toBeUndefined();
    }
    expect(net.calls).toHaveLength(0);
  });
});

describe("断られた直後の人の名前", () => {
  it("Opus が補足文つきで1回だけ判定し、「表示」はふつうに保存する", async () => {
    await enable();
    const net = stubNetwork({ opus: "ALLOW" });
    expect(await check("tsugi", { rejected: ["one", "two", "three", "four"] })).toEqual({ ok: true });
    expect(net.models()).toEqual([OPUS]);
    // 新しいものから3件を、入力した順に
    expect(net.calls[0].content).toBe(
      "<name>tsugi</name>\n\n補足<rejected>two</rejected><rejected>three</rejected><rejected>four</rejected>",
    );
    expect(await saved("tsugi")).toMatchObject({ verdict: "allow", confirmed: 1, decided_by: OPUS, prompt_version: "v1+retry" });
    expect(await count("second")).toBe(1);
    expect(await count("check")).toBeNull();
  });

  it("「隠す」は本人に断るだけで、全員に使う判定にはしない", async () => {
    await enable();
    stubNetwork({ opus: "HIDE" });
    expect(await check("Futsuu", { rejected: ["warui"] })).toEqual({ ok: false });
    expect(await saved("futsuu")).toBeNull();
    const [row] = await retries();
    expect(row).toMatchObject({ name: "Futsuu", rejected: '["warui"]', category: "sexual", decided_by: OPUS });
    expect(Object.keys(row).sort()).toEqual(
      ["category", "created_at", "decided_by", "id", "name", "prompt_version", "rejected"],
    );

    // ほかの人はふつうの審査
    const net = stubNetwork({ sonnet: "ALLOW" });
    expect(await check("futsuu", { ip: "203.0.113.9" })).toEqual({ ok: true });
    expect(net.models()).toEqual([SONNET]);
  });

  it("判定済みの名前は保存した判定で、断られた名前と同じ名前は AI を呼ばずに決める", async () => {
    await enable();
    await seed("osumi", "allow");
    const net = stubNetwork();
    expect(await check("Osumi", { rejected: ["warui", "osumi"] })).toEqual({ ok: true });
    expect(await check("WARUI", { rejected: ["warui", "a", "b", "c", "d"] })).toEqual({ ok: false });
    expect(net.calls).toHaveLength(0);
    expect(await retries()).toHaveLength(0);
  });

  it("名前の規則に合わないものは使わない", async () => {
    await enable();
    const net = stubNetwork({ sonnet: "ALLOW", opus: "ALLOW" });
    await check("aaa1", { rejected: ["</rejected>", "elevenchars", "日本語", "", 5, null, "ok_name"] });
    expect(net.calls[0].content).toContain("補足<rejected>ok_name</rejected>");
    // 使えるものが残らなければ、ふつうの審査
    await check("aaa2", { rejected: ["</rejected>"] });
    await check("aaa3", { rejected: "ok_name" });
    expect(net.models()).toEqual([OPUS, SONNET, SONNET]);
  });

  it("Opus の枠を使い切ったら Sonnet が1回だけ判定する", async () => {
    await enable({ limit_second: 0 });
    const net = stubNetwork({ sonnet: "HIDE" });
    expect(await check("tsugi", { rejected: ["warui"] })).toEqual({ ok: false });
    expect(net.models()).toEqual([SONNET]);
    expect(net.calls[0].content).toContain("<rejected>warui</rejected>");
    expect(await saved("tsugi")).toBeNull();
    expect((await retries())[0]).toMatchObject({ name: "tsugi", decided_by: SONNET });
    expect(await count("check")).toBe(1);
  });

  it("失敗したら辞書で決める", async () => {
    await enable();
    stubNetwork({ opus: () => new Response("", { status: 500 }) });
    expect(await check("tsugi", { rejected: ["warui"] })).toEqual({ ok: true });
    expect(await check("bakatsugi", { rejected: ["warui"] })).toEqual({ ok: false });
    expect(await retries()).toHaveLength(0);
    expect(await saved("tsugi")).toBeNull();
  });
});

describe("件数の上限", () => {
  it("1日の枠を使い切ったら辞書で決め、知らせるのは1回だけ", async () => {
    await enable({ limit_check: 2 });
    const net = stubNetwork({ sonnet: "ALLOW" });
    for (const name of ["n1", "n2", "n3", "bakan4", "n5"]) {
      expect(await check(name), name).toEqual({ ok: name !== "bakan4" });
    }
    expect(net.calls).toHaveLength(2);
    expect(net.discord).toHaveLength(1);
    // 対局に入るときの枠は別
    expect(await enter("n3")).toBe("n3");
    expect(net.calls).toHaveLength(3);
    expect(await count("match")).toBe(1);
  });

  it("Opus の枠を使い切ったら、「隠す」は確認がまだの状態で保存する", async () => {
    await enable({ limit_second: 0 });
    const net = stubNetwork({ sonnet: "HIDE" });
    expect(await check("kakunin")).toEqual({ ok: false });
    expect(await saved("kakunin")).toMatchObject({ verdict: "hide", confirmed: 0 });
    expect(net.models()).toEqual([SONNET]);
  });

  it("1つの接続元から審査に送る新しい名前は上限まで。日本時間の0時に戻る", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOON });
    await enable({ limit_client: 3 });
    await seed("sumi", "allow");
    const net = stubNetwork({ sonnet: "ALLOW", opus: "HIDE" });
    // 名前を決めたときと、対局に入るときの合計で数える
    await check("a1");
    await enter("a2");
    await check("a3", { rejected: ["warui"] });
    const sent = net.calls.length;
    expect(sent).toBe(3);

    expect(await check("a4")).toEqual({ ok: false, reason: "daily_limit" });
    expect(await check("a5", { rejected: ["warui"] })).toEqual({ ok: false, reason: "daily_limit" });
    expect(await check("sumi")).toEqual({ ok: true });
    expect(await check("Player1234")).toEqual({ ok: true });
    // 対局には辞書の判定で入れる
    expect(await enter("a6")).toBe("a6");
    expect(await enter("bakaa6")).toBeNull();
    expect(net.calls).toHaveLength(sent);
    // 別の接続元には関係しない
    expect(await check("a7", { ip: "203.0.113.99" })).toEqual({ ok: true });

    vi.setSystemTime(Date.parse("2027-01-11T00:00:01+09:00"));
    expect(await check("a4")).toEqual({ ok: true });
  });

  it("AI に送らなかった名前は、接続元の件数に入れない", async () => {
    await enable({ limit_check: 0, limit_client: 1 });
    stubNetwork({ sonnet: "ALLOW" });
    expect(await check("b1")).toEqual({ ok: true });
    expect(await check("b2")).toEqual({ ok: true });
    expect(await enter("b3")).toBe("b3");
    expect(await saved("b3")).toMatchObject({ verdict: "allow" });
    expect(await check("b4")).toEqual({ ok: false, reason: "daily_limit" });
  });

  it("IP アドレスはどの表にも残さず、同じ接続元でも日ごとに違う値になる", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOON });
    await enable();
    stubNetwork({ sonnet: "ALLOW" });
    await check("c1");
    vi.setSystemTime(NOON + 24 * 60 * 60 * 1000);
    await check("c2");
    const { results } = await env.DB.prepare("SELECT * FROM name_review_client ORDER BY day").all<{ client: string }>();
    expect(results).toHaveLength(2);
    expect(results[0].client).not.toBe(results[1].client);
    expect(JSON.stringify(results)).not.toContain("203.0.113");

    // 定期実行で、前日までの件数を消す
    await worker.scheduled(createScheduledController({ cron: "0 19 * * *", scheduledTime: Date.now() }), testEnv);
    expect((await env.DB.prepare("SELECT day FROM name_review_client").all()).results).toEqual([{ day: "2027-01-11" }]);
  });

  it("断った名前の記録は90日で消す", async () => {
    await enable();
    stubNetwork({ opus: "HIDE" });
    await check("furui", { rejected: ["warui"] });
    await pruneNameReview(env.DB, Date.now() + 89 * 24 * 60 * 60 * 1000);
    expect(await retries()).toHaveLength(1);
    await pruneNameReview(env.DB, Date.now() + 91 * 24 * 60 * 60 * 1000);
    expect(await retries()).toHaveLength(0);
  });

  it("失敗が続いたら1回だけ知らせる", async () => {
    await enable();
    const net = stubNetwork({ sonnet: () => new Response("", { status: 500 }) });
    for (let i = 0; i < 12; i++) await check(`d${i}`);
    expect(net.discord).toHaveLength(1);
    expect(net.discord[0]).toContain("HTTP 500");
  });

  it("IPv6 は /64 で1つに数える", () => {
    expect(clientNetwork("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:1:2");
    expect(clientNetwork("2001:0db8:0001:0002::1")).toBe("2001:db8:1:2");
    expect(clientNetwork("2001:db8::1")).toBe("2001:db8:0:0");
    expect(clientNetwork("203.0.113.7")).toBe("203.0.113.7");
    expect(clientNetwork("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(clientNetwork("unknown")).toBe("unknown");
  });
});

describe("API の入口", () => {
  const UID_A = "11111111-1111-4111-8111-111111111111";
  const UID_B = "22222222-2222-4222-8222-222222222222";
  let ipSeq = 0;

  async function request(path: string, init: RequestInit & { ip?: string } = {}) {
    const ctx = createExecutionContext();
    const headers = new Headers(init.headers);
    headers.set("CF-Connecting-IP", init.ip ?? `198.51.100.${++ipSeq}`);
    const res = await worker.fetch(
      new Request(`https://example.com${path}`, { ...init, headers }) as never, testEnv, ctx,
    );
    return { res, done: () => waitOnExecutionContext(ctx) };
  }
  const post = (path: string, body: unknown, ip?: string) =>
    request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), ip });

  it("名前の確認は POST の JSON だけを受け取り、文字を整えてから判定する", async () => {
    await enable();
    const net = stubNetwork({ sonnet: "ALLOW" });
    const { res, done } = await post("/api/name-check", { name: "ｙｕｋｉ!abcdefgh", rejected: [] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(res.headers.get("cache-control")).toContain("no-store");
    await done();
    expect(net.calls[0].content).toBe("<name>yukiabcdef</name>");

    expect((await request("/api/name-check")).res.status).toBe(405);
    expect((await request("/api/name-check", { method: "POST", body: "{}" })).res.status).toBe(415);
    const huge = await request("/api/name-check", {
      method: "POST", body: "{}", headers: { "content-type": "application/json", "content-length": "3000" },
    });
    expect(huge.res.status).toBe(400);
  });

  it("続けて何度も送られたら断る", async () => {
    stubNetwork();
    const statuses = new Set<number>();
    for (let i = 0; i < 61; i++) statuses.add((await post("/api/name-check", { name: "taro" }, "192.0.2.1")).res.status);
    expect([...statuses]).toEqual([200, 429]);
  });

  it("友達対戦の作成と参加では、出してよい名前だけを相手に渡す", async () => {
    await enable();
    await seed("kakusu", "hide");
    await seed("bakabon", "allow");
    stubNetwork();
    const created = await post("/api/rooms", { uid: UID_A, displayName: "Kakusu" });
    const room = await created.res.json<any>();
    expect(room.match.sente_name ?? room.match.gote_name).toBeNull();
    const joined = await post(`/api/rooms/${room.match.room_code}/join`, { uid: UID_B, displayName: "BakaBon" });
    const { match } = await joined.res.json<any>();
    expect([match.sente_name, match.gote_name].filter(Boolean)).toEqual(["BakaBon"]);
  });

  it("だれかと対戦では、名前が原因で対局に入れなくなることがない", async () => {
    await enable();
    await seed("kakusu", "hide");
    const net = stubNetwork({ sonnet: () => new Response("", { status: 500 }) });
    for (const [uid, name] of [[UID_A, "kakusu"], [UID_B, "atarashii"]]) {
      const { res, done } = await request(`/api/match/ws?uid=${uid}&name=${name}`, { headers: { Upgrade: "websocket" } });
      expect(res.status).toBe(101);
      res.webSocket!.accept();
      res.webSocket!.close();
      await done();
    }
    expect(net.models()).toEqual([SONNET]);
  });

  it("人数の取得口は、名前を送ったときだけ相手に出るかを返す", async () => {
    await enable();
    await seed("kakusu", "hide");
    await seed("mada", "hide", 0, SONNET);
    const net = stubNetwork();
    const nameOk = async (query: string) =>
      (await (await request(`/api/online-stats?uid=${UID_A}${query}`)).res.json<any>()).nameOk;
    expect(await nameOk("&name=Kakusu")).toBe(false);
    expect(await nameOk("&name=mada")).toBe(false);
    expect(await nameOk("&name=hajimete")).toBe(true);
    expect(await nameOk("")).toBeUndefined();
    expect(net.calls).toHaveLength(0);
  });
});
