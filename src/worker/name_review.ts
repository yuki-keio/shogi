// SPDX-License-Identifier: GPL-3.0-only

// 表示名の審査。自由入力の名前を Claude に判定させ、結果を D1 に保存して全員に使う。
//
// - 最初の判定は Sonnet。「隠す」になった名前だけ Opus が同じ指示文で確認し、その結果で確定する。
//   確認が済むまでは隠しておく（審査待ちの表は無く、済まなかった名前は次に使われたときに続きから審査する）。
// - 名前を決めた人が直前に断られていたら、断られた名前を添えて Opus が1回だけ判定する。
//   🔴 このときの「隠す」はその人に断るだけで、全員に使う判定として保存しない。断られた名前は画面から届くので、
//      保存すると、うその名前を送って普通の名前を全員に対して隠せてしまう。
// - 審査できないとき（止めている・枠切れ・失敗・DB の不調）は辞書（name_filter.ts）で決める。
//   名前が原因で対局に入れなくなる経路を作らないこと。
// - 指示文と件数の上限は D1 の name_review_config に置く。uid と IP アドレスは保存しない。

import type { Env } from "./env";
import { isProfane } from "./name_filter";
import { notifyDiscord } from "./notify";
import { clientDayKey } from "./token";
import { isGeneratedName } from "../nickname/words";

const API_URL = "https://api.anthropic.com/v1/messages";
const API_VERSION = "2026-10-21";
const SONNET = "claude-sonnet-5-5";
const OPUS = "claude-opus-5-5";
const API_TIMEOUT_MS = { [SONNET]: 10_000, [OPUS]: 15_000 };
// 対局に入る処理も待つので短くする。過ぎたら辞書で決める
const DB_TIMEOUT_MS = 1_000;
const API_ERROR_NOTIFY_AT = 10;
const RETRY_KEEP_MS = 90 * 24 * 60 * 60 * 1000;
// 断られた名前を受け取る数と、そのうち AI に見せる数（どちらも新しいものから）
const REJECTED_MAX = 20;
const REJECTED_SHOWN = 3;

const CATEGORIES = ["sexual", "insult", "violence", "spam", "impersonation", "other"];
const SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["ALLOW", "HIDE"] },
    category: { type: "string", enum: ["none", ...CATEGORIES] },
  },
  required: ["verdict", "category"],
  additionalProperties: false,
};

type Verdict = "allow" | "hide";
type Kind = "check" | "match" | "second";
type Saved = { verdict: Verdict; confirmed: number };
type Config = {
  prompt: string;
  retry_hint: string;
  prompt_version: string;
  limit_check: number;
  limit_match: number;
  limit_second: number;
  limit_client: number;
};
type State = { config: Config; saved: Saved | null };
type Answer = { verdict: Verdict; category: string | null; model: string };

/**
 * 審査1件。ok は「いま返事をするなら使えると答えるか」で、審査が進むたびに変わる
 * （返事の期限が来たら、その時点の値を返す）。limited は1つの接続元の1日の件数を超えたこと
 */
type Job = {
  env: Env;
  config: Config;
  name: string;
  ip: string;
  now: number;
  ok: boolean;
  limited: boolean;
};

class ApiFailure extends Error {}

// ---- 名前の種類 -----------------------------------------------------------------

/**
 * 審査しない名前。二つ名は語彙が閉じている。初期名は同じ番号の人が何人もいて、1人分の判定が全員に効くため。
 * 小文字の "player4545" は自分で入力した名前なので審査する
 */
function needsNoReview(name: string): boolean {
  return isGeneratedName(name) || /^Player\d{4}$/.test(name);
}

/** 本物のコンピューターの相手と見分けがつかない名前（画面側の isReservedOpponentName）。審査を止めている間も隠す */
function isReservedName(name: string): boolean {
  return name.toLowerCase() === "com";
}

// ---- 入口 -----------------------------------------------------------------------

/**
 * 対局に入るときの表示名。null なら相手には「匿名プレイヤー」と出る。
 * まだ判定が確定していない名前は返事の後に審査し、次の対局から反映する
 */
export async function resolveDisplayName(
  env: Env,
  ctx: ExecutionContext,
  name: string | null,
  ip: string,
): Promise<string | null> {
  if (!name || needsNoReview(name)) return name;
  if (isReservedName(name)) return null;
  const state = await loadStateOrNull(env.DB, name);
  if (state && !state.saved?.confirmed) {
    ctx.waitUntil(run(newJob(env, state.config, name, ip), (job) => review(job, state.saved, "match")));
  }
  const ok = state?.saved ? state.saved.verdict === "allow" : !isProfane(name);
  return ok ? name : null;
}

/** 名前を決めたときの確認。deadline（epoch ms）までに返事をし、終わらなかった審査は後ろで続けて結果を保存する */
export async function checkName(
  env: Env,
  ctx: ExecutionContext,
  name: string | null,
  rejectedInput: unknown,
  ip: string,
  deadline: number,
): Promise<{ ok: boolean; reason?: "daily_limit" }> {
  if (!name || needsNoReview(name)) return { ok: true };
  if (isReservedName(name)) return { ok: false };
  const state = await loadStateOrNull(env.DB, name);
  if (!state) return { ok: !isProfane(name) };
  const { config, saved } = state;
  if (saved?.confirmed) return { ok: saved.verdict === "allow" };
  const rejected = parseRejected(rejectedInput);
  if (rejected.some((r) => r.toLowerCase() === name.toLowerCase())) return { ok: false };

  const job = newJob(env, config, name, ip);
  const work = run(job, () =>
    !saved && rejected.length ? reviewRetry(job, rejected.slice(-REJECTED_SHOWN)) : review(job, saved, "check"));
  ctx.waitUntil(work);
  await timeLimit(work, deadline - Date.now()).catch(() => {});
  return job.limited ? { ok: false, reason: "daily_limit" } : { ok: job.ok };
}

/** 使っている名前が相手に出るか（保存済みの判定だけを見る）。読めなければ undefined */
export async function isNameShown(env: Env, name: string | null): Promise<boolean | undefined> {
  if (!name || needsNoReview(name)) return true;
  if (isReservedName(name)) return false;
  try {
    return (await loadState(env.DB, name))?.saved?.verdict !== "hide";
  } catch {
    return undefined;
  }
}

/** 毎日の定期実行で、前日までの接続元ごとの件数と、古くなった記録を消す */
export async function pruneNameReview(db: D1Database, now: number): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM name_review_client WHERE day < ?1").bind(dayJst(now)),
    db.prepare("DELETE FROM name_review_retry WHERE created_at < ?1").bind(now - RETRY_KEEP_MS),
  ]);
}

// ---- 審査 -----------------------------------------------------------------------

function newJob(env: Env, config: Config, name: string, ip: string): Job {
  return { env, config, name, ip, now: Date.now(), ok: !isProfane(name), limited: false };
}

/** 失敗しても例外にしない。途中まで進んだ job.ok がそのまま答えになる */
async function run(job: Job, work: (job: Job) => Promise<void>): Promise<void> {
  if (!job.env.ANTHROPIC_API_KEY) {
    console.error("name review skipped: ANTHROPIC_API_KEY is not set");
    return;
  }
  try {
    await work(job);
  } catch (e) {
    console.error("name review failed:", String(e));
    if (e instanceof ApiFailure) await countFailure(job, e.message).catch(() => {});
  }
}

/** ふつうの審査。最初の判定が済んでいる名前（saved）は、確認だけをする */
async function review(job: Job, saved: Saved | null, kind: "check" | "match"): Promise<void> {
  if (!saved) {
    if (!(await takeClientSlot(job))) return;
    if (!(await reserve(job, kind))) return returnClientSlot(job);
    const answer = await ask(job, SONNET);
    job.ok = answer.verdict === "allow";
    saved = await saveNew(job, answer, job.ok, job.config.prompt_version);
  }
  if (saved.confirmed) return;

  job.ok = false;
  if (!(await reserve(job, "second"))) return;
  const answer = await ask(job, OPUS);
  // 手で決めた行（confirmed = 1）は書き換えない
  await saveAndRead(job, job.env.DB
    .prepare(
      `UPDATE name_review
          SET verdict = ?2, confirmed = 1, category = ?3, decided_by = ?4, prompt_version = ?5
        WHERE name = ?1 AND confirmed = 0`,
    )
    .bind(job.name.toLowerCase(), answer.verdict, answer.category, answer.model, job.config.prompt_version));
}

/** 直前に断られた人の名前の審査。rejected は断られた名前（古い順） */
async function reviewRetry(job: Job, rejected: string[]): Promise<void> {
  if (!(await takeClientSlot(job))) return;
  const opus = await reserve(job, "second");
  if (!opus && !(await reserve(job, "check"))) return returnClientSlot(job);
  const answer = await ask(job, opus ? OPUS : SONNET, rejected);
  job.ok = answer.verdict === "allow";
  const version = `${job.config.prompt_version}+retry`;
  if (job.ok) {
    await saveNew(job, answer, true, version);
    return;
  }
  await job.env.DB
    .prepare(
      `INSERT INTO name_review_retry (name, rejected, category, decided_by, prompt_version, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
    )
    .bind(job.name, JSON.stringify(rejected), answer.category, answer.model, version, job.now)
    .run();
}

function saveNew(job: Job, answer: Answer, confirmed: boolean, version: string): Promise<Saved> {
  return saveAndRead(job, job.env.DB
    .prepare(
      `INSERT INTO name_review (name, sample, verdict, confirmed, category, decided_by, prompt_version, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) ON CONFLICT (name) DO NOTHING`,
    )
    .bind(
      job.name.toLowerCase(), job.name, answer.verdict, confirmed ? 1 : 0,
      answer.category, answer.model, version, job.now,
    ));
}

/** 書いた後に読み直す。同じ名前を同時に審査していると自分の結果が書かれないことがあり、保存されている方を答えにする */
async function saveAndRead(job: Job, write: D1PreparedStatement): Promise<Saved> {
  const { DB } = job.env;
  const [, read] = await DB.batch<Saved>([
    write,
    DB.prepare("SELECT verdict, confirmed FROM name_review WHERE name = ?1").bind(job.name.toLowerCase()),
  ]);
  const saved = read.results[0];
  job.ok = saved.verdict === "allow";
  return saved;
}

/** Claude に1件判定させる。再試行はしない。読めない答えも失敗として扱う */
async function ask(job: Job, model: typeof SONNET | typeof OPUS, rejected: string[] = []): Promise<Answer> {
  const { config } = job;
  const hint = rejected.length
    ? `\n\n${config.retry_hint.replace("{R}", () => rejected.join("</rejected><rejected>"))}`
    : "";
  // Opus は考える処理を止められないので max_tokens に余裕を取る。指示文は、件数の多い Sonnet だけキャッシュする
  const perModel = model === OPUS
    ? { max_tokens: 2048, system: config.prompt }
    : {
        max_tokens: 256,
        system: [{ type: "text", text: config.prompt, cache_control: { type: "ephemeral", ttl: "1h" } }],
        thinking: { type: "between_tools" },
      };
  let data: { stop_reason?: string; content?: Array<{ type: string; text?: string }> };
  try {
    const res = await fetch(API_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": job.env.ANTHROPIC_API_KEY ?? "",
        "anthropic-version": API_VERSION,
      },
      body: JSON.stringify({
        model,
        ...perModel,
        messages: [{ role: "user", content: `<name>${job.name}</name>${hint}` }],
        output_config: { effort: "low", format: { type: "json_schema", schema: SCHEMA } },
      }),
      signal: AbortSignal.timeout(API_TIMEOUT_MS[model]),
    });
    if (!res.ok) throw new ApiFailure(`HTTP ${res.status}`);
    data = await res.json();
  } catch (e) {
    throw e instanceof ApiFailure ? e : new ApiFailure((e as Error)?.name ?? "error");
  }
  // 断られた・途中で切れた答えは読まない
  if (data?.stop_reason !== "end_turn") throw new ApiFailure(`stop_reason ${data?.stop_reason}`);
  let answer: { verdict?: unknown; category?: unknown } | null = null;
  try {
    answer = JSON.parse(data.content?.find((block) => block.type === "text")?.text ?? "");
  } catch {
    // 下で読めない答えとして扱う
  }
  if (answer?.verdict === "ALLOW") return { verdict: "allow", category: null, model };
  if (answer?.verdict === "HIDE") {
    const category = CATEGORIES.includes(answer.category as string) ? (answer.category as string) : "other";
    return { verdict: "hide", category, model };
  }
  throw new ApiFailure("unreadable answer");
}

// ---- 件数 -----------------------------------------------------------------------

const NOTICE_TITLE = "将棋Web 表示名の審査";
const LIMIT_NOTICE: Record<Kind, (limit: number) => string> = {
  check: (n) => `名前を決めたときの審査が、今日の上限（${n}件）に達しました。残りの名前は辞書で判定し、対局に入るときに審査します。`,
  match: (n) => `対局に入るときの審査が、今日の上限（${n}件）に達しました。残りの名前は辞書で判定し、明日以降に審査します。`,
  second: (n) =>
    `Opus の判定が、今日の上限（${n}件）に達しました。「隠す」の確認を待つ名前は隠したままにし、明日以降に確認します。断られた直後の人の名前は Sonnet が判定します。`,
};

function dayJst(now: number): string {
  return new Date(now + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** 1日の枠から1件確保する。n は上限の次の1回まで増え、その1回だけ知らせる */
async function reserve(job: Job, kind: Kind): Promise<boolean> {
  const limit = job.config[`limit_${kind}`];
  const row = await job.env.DB
    .prepare(
      `INSERT INTO name_review_daily (day, kind, n) VALUES (?1, ?2, 1)
       ON CONFLICT (day, kind) DO UPDATE SET n = n + 1 WHERE n <= ?3 RETURNING n`,
    )
    .bind(dayJst(job.now), kind, limit)
    .first<{ n: number }>();
  if (row && row.n > limit) await notifyDiscord(job.env, NOTICE_TITLE, LIMIT_NOTICE[kind](limit));
  return row !== null && row.n <= limit;
}

async function countFailure(job: Job, reason: string): Promise<void> {
  const row = await job.env.DB
    .prepare(
      `INSERT INTO name_review_daily (day, kind, n) VALUES (?1, 'error', 1)
       ON CONFLICT (day, kind) DO UPDATE SET n = n + 1 RETURNING n`,
    )
    .bind(dayJst(job.now))
    .first<{ n: number }>();
  if (row?.n !== API_ERROR_NOTIFY_AT) return;
  await notifyDiscord(
    job.env,
    NOTICE_TITLE,
    `今日は Claude API の呼び出しが${row.n}回失敗しました（最後：${reason}）。失敗した名前は辞書で判定し、次に使われたときに審査します。続くときは Console の上限と鍵を確認してください。`,
  );
}

/** IPv6 は1人が /64 の中でいくらでも変えられるので、/64 を1つの接続元として数える */
export function clientNetwork(ip: string): string {
  if (!ip.includes(":") || ip.includes(".")) return ip.slice(ip.lastIndexOf(":") + 1);
  const [head, tail] = ip.split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const rest = tail ? tail.split(":") : [];
    while (groups.length + rest.length < 8) groups.push("0");
    groups.push(...rest);
  }
  return groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16)).join(":");
}

/** まだ判定していない名前を AI に送る前に、接続元ごとの件数から1件確保する。超えていれば limited を立てて false */
async function takeClientSlot(job: Job): Promise<boolean> {
  const day = dayJst(job.now);
  const row = await job.env.DB
    .prepare(
      `INSERT INTO name_review_client (day, client, n) VALUES (?1, ?2, 1)
       ON CONFLICT (day, client) DO UPDATE SET n = n + 1 WHERE n < ?3 RETURNING n`,
    )
    .bind(day, await clientDayKey(clientNetwork(job.ip), day, job.env.TOKEN_SECRET), job.config.limit_client)
    .first();
  job.limited = row === null;
  return !job.limited;
}

/** AI に送らなかった分を戻す */
async function returnClientSlot(job: Job): Promise<void> {
  const day = dayJst(job.now);
  await job.env.DB
    .prepare("UPDATE name_review_client SET n = n - 1 WHERE day = ?1 AND client = ?2 AND n > 0")
    .bind(day, await clientDayKey(clientNetwork(job.ip), day, job.env.TOKEN_SECRET))
    .run();
}

// ---- 部品 -----------------------------------------------------------------------

/** 審査の設定と、保存済みの判定。審査を止めているときは null（保存済みの判定も使わない） */
async function loadState(db: D1Database, name: string): Promise<State | null> {
  const row = await timeLimit(
    db
      .prepare(
        `SELECT c.*, r.verdict, r.confirmed
           FROM name_review_config c LEFT JOIN name_review r ON r.name = ?1
          WHERE c.id = 1 AND c.enabled = 1`,
      )
      .bind(name.toLowerCase())
      .first<Config & { verdict: Verdict | null; confirmed: number | null }>(),
    DB_TIMEOUT_MS,
  );
  if (!row) return null;
  return { config: row, saved: row.verdict ? { verdict: row.verdict, confirmed: row.confirmed ?? 0 } : null };
}

async function loadStateOrNull(db: D1Database, name: string): Promise<State | null> {
  try {
    return await loadState(db, name);
  } catch (e) {
    console.error("name review state failed:", String(e));
    return null;
  }
}

/** 画面から届いた「断られた名前」のうち、名前の規則に合うものだけを使う */
function parseRejected(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  return input
    .slice(-REJECTED_MAX)
    .filter((name): name is string => typeof name === "string" && /^[A-Za-z0-9_\-.]{1,10}$/.test(name));
}

function timeLimit<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), Math.max(0, ms));
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}
