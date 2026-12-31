// SPDX-License-Identifier: GPL-3.0-only

// ソフト指しの通報（POST /api/rooms/{code}/report）と、通報された人の再審査。
// 通報が記録されること、対局記録の保存が済んでから1回だけ再審査が始まること、
// 再審査が平均だけで決まり、自動の判定と混ざらないことを確かめる。
// 基準の数値は test/fixtures/fairplay-config.json の架空の値（本物は秘密の設定値でリポジトリに置かない）。

import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import fixture from "./fixtures/fairplay-config.json";
import {
  FP_CANDIDATE,
  FP_CLEARED,
  FP_NONE,
  FP_RESTRICTED,
  parseLineConfig,
  parseReportRule,
} from "../src/worker/fairplay";
import { judgeReport, parseJudgeConfig, type JudgeGame } from "../src/worker/fairplay_judge";
import { RECORD_KEEP_MS } from "../src/worker/game_record";
import type { MatchRoom } from "../src/worker/match_room";
import { internalFromDisplay, START_RANK } from "../src/worker/rating";
import { pruneReports, REPORT_DAILY_LIMIT } from "../src/worker/report";
import { signPlayerToken } from "../src/worker/token";
import { processCandidate, type ScorerDeps } from "../src/fairplay/scorer";
import { stopClock } from "./stop-clock";

const CONFIG = parseJudgeConfig(JSON.stringify(fixture))!;
const RULE = parseReportRule(JSON.stringify(fixture))!;
const J = fixture.judge;
const UID_A = "aaaaaaaa-1111-4111-8111-111111111111";
const UID_B = "bbbbbbbb-2222-4222-8222-222222222222";
const UID_C = "cccccccc-3333-4333-8333-333333333333";

type ScorerStub = { wakes(uid: string): Promise<number> };
const wakes = (uid: string) => (env.FAIRPLAY.getByName("global") as unknown as ScorerStub).wakes(uid);

beforeEach(async () => {
  await env.RECORDS.exec("DELETE FROM online_game_record");
  await env.RECORDS.exec("DELETE FROM fairplay_game");
  await env.RECORDS.exec("DELETE FROM fairplay_report");
  await env.DB.exec("DELETE FROM rated_game");
  await env.DB.exec("DELETE FROM player_rating");
});

type PlayerRow = {
  fp_state: number;
  fp_lines: string | null;
  fp_judged_at: number | null;
  fp_detail: string | null;
  rp_at: number | null;
  rp_games: number | null;
  games: number;
};

async function player(uid: string): Promise<PlayerRow | null> {
  return env.DB.prepare(
    `SELECT fp_state, fp_lines, fp_judged_at, fp_detail, rp_at, rp_games, wins + losses + draws AS games
       FROM player_rating WHERE uid = ?1`,
  )
    .bind(uid)
    .first<PlayerRow>();
}

async function seedPlayer(uid: string, values: { wins?: number; fp_state?: number; fp_lines?: string; rp_at?: number; rp_games?: number; rating?: number } = {}) {
  await env.DB.prepare(
    `INSERT INTO player_rating (uid, rating, best_rank, updated_at, wins, fp_state, fp_lines, rp_at, rp_games)
     VALUES (?1, ?2, ?3, 0, ?4, ?5, ?6, ?7, ?8)`,
  )
    .bind(
      uid,
      internalFromDisplay(values.rating ?? 1500),
      START_RANK,
      values.wins ?? 0,
      values.fp_state ?? FP_NONE,
      values.fp_lines ?? null,
      values.rp_at ?? null,
      values.rp_games ?? null,
    )
    .run();
}

async function reports() {
  const { results } = await env.RECORDS.prepare(
    "SELECT room_code, reporter_uid, target_uid FROM fairplay_report ORDER BY room_code, reporter_uid",
  ).all<{ room_code: string; reporter_uid: string; target_uid: string }>();
  return results;
}

describe("再審査の設定", () => {
  it("is off when judge.report is missing or incomplete, without stopping the automatic judging", () => {
    const { report, ...judge } = fixture.judge;
    const { gap: _gap, ...noGap } = report;
    for (const broken of [judge, { ...judge, report: noGap }, { ...judge, report: { ...report, avg: "x" } }]) {
      const text = JSON.stringify({ ...fixture, judge: broken });
      expect(parseReportRule(text)).toBeNull();
      expect(parseLineConfig(text)).not.toBeNull();
      expect(parseJudgeConfig(text)).not.toBeNull();
    }
    for (const text of [undefined, "", "{", "null", "{}"]) expect(parseReportRule(text)).toBeNull();
    expect(RULE).toEqual(report);
  });
});

describe("再審査の判定", () => {
  let seq = 0;
  const game = (losses: number[], opts: Partial<JudgeGame> = {}): JudgeGame => {
    seq += 1;
    return {
      roomCode: `J${seq}`,
      score2: 2,
      moves: 10,
      awayMoves: 0,
      scored: losses.map((loss) => ({ loss, away: false })),
      ...opts,
    };
  };
  const fill = (n: number, loss: number) => Array<number>(n).fill(loss);
  const judge = (games: JudgeGame[], rating = 1500) => judgeReport(CONFIG, RULE, rating, games);

  it("restricts at the average and clears just above it", () => {
    const at = judge([game(fill(RULE.moves, RULE.avg))]);
    expect(at.kind === "restrict" && at.detail).toMatchObject({ line: "report", rule: "avg", games: 1, moves: RULE.moves });
    const above = judge([game([...fill(RULE.moves - 1, RULE.avg), RULE.avg + 1])]);
    expect(above.kind === "clear" && above.detail.rule).toBe("clear");
  });

  it("ignores the share of near-best moves", () => {
    const losses = [...fill(RULE.moves - 1, 0), 500];
    expect((RULE.moves - 1) / RULE.moves).toBeGreaterThan(J.near.share);
    expect(judge([game(losses)]).kind).toBe("clear");
  });

  it("uses the same rule for strong players", () => {
    expect(J.top.avg).toBeLessThan(RULE.avg);
    expect(judge([game(fill(RULE.moves, RULE.avg))], J.top.rating + 100).kind).toBe("restrict");
  });

  it("counts lost games and games without leaving the screen", () => {
    const half = RULE.moves / 2;
    const d = judge([game(fill(half, 0), { score2: 0 }), game(fill(half, 0), { awayMoves: 10 })]);
    expect(d.kind === "restrict" && d.detail.games).toBe(2);
  });

  it("asks for the newest unscored game, stops early when hopeless, and waits when games run out", () => {
    const unscored = game([], { scored: null });
    expect(judge([game(fill(2, 0)), unscored, game([], { scored: null })])).toEqual({ kind: "score", roomCode: unscored.roomCode });
    const hopeless = judge([game(fill(3, 500)), unscored]);
    expect(hopeless.kind === "clear" && hopeless.detail.rule).toBe("hopeless");
    expect(judge([game(fill(RULE.moves - 1, 0))])).toEqual({ kind: "wait" });
  });
});

// ---- 対局部屋 ----------------------------------------------------------------------

const SENTE_76 = { type: "move" as const, fromX: 2, fromY: 6, toX: 2, toY: 5 };
let roomSeq = 0;

/** 先手 UID_A・後手 UID_B の部屋。先手が1手指したところまで進める */
async function setUpRoom(matchType: "matchmaking" | "invite" = "matchmaking") {
  roomSeq += 1;
  // 部屋コードに使えない数字があるので、英字に置き換える
  const code = `FPRP${String(roomSeq).padStart(6, "0").replace(/\d/g, (digit) => "ABCDEFGHJK"[Number(digit)])}`;
  const stub = env.MATCH_ROOM.getByName(code);
  const created = await stub.createRoom({
    roomCode: code,
    uid: UID_A,
    displayName: null,
    sidePref: "sente",
    tcType: "per_move",
    tcSeconds: 30,
    matchType,
    bestRank: matchType === "matchmaking" ? START_RANK : undefined,
  });
  if (!created.ok) throw new Error("createRoom failed");
  const joined = await stub.join({ uid: UID_B, displayName: null, bestRank: matchType === "matchmaking" ? START_RANK : undefined });
  if (!joined.ok) throw new Error("join failed");
  const moved = await stub.submitMove({ side: "sente", uid: UID_A, expectedRevision: 0, move: SENTE_76, away: 0, awayMs: 0 });
  if (!moved.ok) throw new Error("move failed");
  return { code, stub };
}

const resign = (stub: DurableObjectStub<MatchRoom>) => stub.resign({ side: "gote", uid: UID_B, expectedRevision: null });
const reportGote = (stub: DurableObjectStub<MatchRoom>) => stub.report({ side: "sente", uid: UID_A });

async function recordState(stub: DurableObjectStub<MatchRoom>) {
  return runInDurableObject(stub, (_instance, state) =>
    state.storage.sql.exec<{ record_state: number; record_attempts: number }>("SELECT record_state, record_attempts FROM match WHERE id = 1").one(),
  );
}

/** 再審査を始める書き込みだけを失敗させる */
async function withReviewStartFailing(run: () => Promise<void>) {
  await env.DB.exec("CREATE TRIGGER rp_fail BEFORE UPDATE OF rp_at ON player_rating BEGIN SELECT RAISE(ABORT, 'rp_fail'); END");
  try {
    await run();
  } finally {
    await env.DB.exec("DROP TRIGGER rp_fail");
  }
}

async function until(predicate: () => Promise<boolean>) {
  const start = Date.now();
  for (let i = 0; !(await predicate()); i++) {
    if (i > 1_000 || Date.now() - start > 10_000) throw new Error("timeout");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("通報の受け付け", () => {
  stopClock();

  it("records a report during the game and starts the review only after the game record is saved", async () => {
    const { code, stub } = await setUpRoom();
    const before = await wakes(UID_B);
    expect(await reportGote(stub)).toEqual({ ok: true });
    expect(await reports()).toEqual([{ room_code: code, reporter_uid: UID_A, target_uid: UID_B }]);
    expect(await player(UID_B)).toBeNull();

    // 初めて指した人は、終局で行ができてから始まる
    const ended = await resign(stub);
    expect(ended.ok && ended.match.winner).toBe("sente");
    expect((await player(UID_B))?.rp_at).toBeNull();
    await runDurableObjectAlarm(stub);
    expect((await player(UID_B))?.rp_at).toBeGreaterThan(0);
    expect((await player(UID_A))?.rp_at).toBeNull();
    expect(await wakes(UID_B)).toBe(before + 1);
    // 通報は勝敗と実力値を変えない
    const after = await stub.getStateFor({ side: "sente", uid: UID_A });
    expect(after.ok && ended.ok && after.match.sente_rating_delta).toBe(ended.ok && ended.match.sente_rating_delta);
  });

  it("starts the review at once when the record is already saved", async () => {
    const { stub } = await setUpRoom();
    await resign(stub);
    await runDurableObjectAlarm(stub);
    const before = await wakes(UID_B);
    expect(await reportGote(stub)).toEqual({ ok: true });
    expect((await player(UID_B))?.rp_at).toBeGreaterThan(0);
    await until(async () => (await wakes(UID_B)) === before + 1);
  });

  it("handles a report between the end of the game and the record", async () => {
    const { stub } = await setUpRoom();
    await resign(stub);
    expect(await reportGote(stub)).toEqual({ ok: true });
    expect((await player(UID_B))?.rp_at).toBeNull();
    await runDurableObjectAlarm(stub);
    expect((await player(UID_B))?.rp_at).toBeGreaterThan(0);
  });

  it("never loses reports that arrive while the record is being saved", async () => {
    // DB の1回の往復を遅くし、通報を送る時刻を少しずつずらして、保存の途中のどこに届いても拾うことを見る
    const slowly = async <T>(run: () => Promise<T>): Promise<T> => {
      await new Promise((resolve) => setTimeout(resolve, 4));
      const value = await run();
      await new Promise((resolve) => setTimeout(resolve, 4));
      return value;
    };
    const slowDb = (db: D1Database) =>
      ({
        prepare: (sql: string) => db.prepare(sql),
        batch: (statements: D1PreparedStatement[]) => slowly(() => db.batch(statements)),
      }) as D1Database;
    const slowRun = (db: D1Database) =>
      ({
        batch: (statements: D1PreparedStatement[]) => db.batch(statements),
        prepare: (sql: string) => ({
          bind: (...values: unknown[]) => {
            const statement = db.prepare(sql).bind(...values);
            return sql.includes("rp_at") ? { run: () => slowly(() => statement.run()) } : statement;
          },
        }),
      }) as unknown as D1Database;
    for (let delay = 0; delay < 40; delay += 2) {
      const { code, stub } = await setUpRoom();
      await resign(stub);
      await runInDurableObject(stub, (instance) => {
        const room = instance as unknown as { env: Record<string, unknown> };
        room.env = { ...room.env, FAIRPLAY: env.FAIRPLAY, RECORDS: slowDb(env.RECORDS), DB: slowRun(env.DB) };
      });
      const reportLater = async () => {
        await new Promise((resolve) => setTimeout(resolve, delay));
        return await stub.report({ side: "gote", uid: UID_B });
      };
      const [first, , second] = await Promise.all([reportGote(stub), runDurableObjectAlarm(stub), reportLater()]);
      expect([first, second]).toEqual([{ ok: true }, { ok: true }]);
      expect((await recordState(stub)).record_state).toBe(1);
      expect((await player(UID_A))?.rp_at, `${code} ${delay}ms`).toBeGreaterThan(0);
      expect((await player(UID_B))?.rp_at, `${code} ${delay}ms`).toBeGreaterThan(0);
      await env.DB.exec("UPDATE player_rating SET rp_at = NULL");
      await env.RECORDS.exec("DELETE FROM fairplay_report");
    }
  });

  it("starts both reviews when the players report each other", async () => {
    const { stub } = await setUpRoom();
    await reportGote(stub);
    await stub.report({ side: "gote", uid: UID_B });
    expect(await reports()).toHaveLength(2);
    await resign(stub);
    await runDurableObjectAlarm(stub);
    expect((await player(UID_A))?.rp_at).toBeGreaterThan(0);
    expect((await player(UID_B))?.rp_at).toBeGreaterThan(0);
  });

  it("starts the review even when the game record cannot be saved", async () => {
    const { stub } = await setUpRoom();
    await reportGote(stub);
    await resign(stub);
    await env.RECORDS.exec("ALTER TABLE online_game_record RENAME TO online_game_record_off");
    try {
      await runDurableObjectAlarm(stub);
      await runDurableObjectAlarm(stub);
      expect((await player(UID_B))?.rp_at).toBeNull();
      await runDurableObjectAlarm(stub);
    } finally {
      await env.RECORDS.exec("ALTER TABLE online_game_record_off RENAME TO online_game_record");
    }
    expect(await recordState(stub)).toEqual({ record_state: 1, record_attempts: 3 });
    expect((await player(UID_B))?.rp_at).toBeGreaterThan(0);
  });

  it("starts the review for games whose per-move columns do not match the move count", async () => {
    const { stub } = await setUpRoom();
    await reportGote(stub);
    await resign(stub);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE match SET ply_ms = '' WHERE id = 1");
    });
    await runDurableObjectAlarm(stub);
    const saved = await env.RECORDS.prepare("SELECT COUNT(*) AS n FROM online_game_record").first<{ n: number }>();
    expect(saved?.n).toBe(0);
    expect((await player(UID_B))?.rp_at).toBeGreaterThan(0);
  });

  it("retries when only the start of the review fails, and keeps the record single", async () => {
    const { stub } = await setUpRoom();
    await reportGote(stub);
    await resign(stub);
    await withReviewStartFailing(async () => {
      await runDurableObjectAlarm(stub);
      expect(await recordState(stub)).toEqual({ record_state: 0, record_attempts: 1 });
    });
    await runDurableObjectAlarm(stub);
    expect((await recordState(stub)).record_state).toBe(1);
    expect((await player(UID_B))?.rp_at).toBeGreaterThan(0);
    const saved = await env.RECORDS.prepare("SELECT COUNT(*) AS n FROM online_game_record").first<{ n: number }>();
    expect(saved?.n).toBe(1);
  });

  it("still judges the automatic lines when starting the review keeps failing", async () => {
    for (let i = 0; i < fixture.minGames; i++) {
      await env.RECORDS.prepare(
        `INSERT INTO fairplay_game (uid, room_code, ended_at, side, score2, moves, away_moves, think_ms, away_ms, ln_sum, ln_sq)
         VALUES (?1, ?2, ?3, 0, 2, 12, 12, 12000, 12000, ?4, ?5)`,
      )
        .bind(UID_A, `SEED${i}`, Date.now() - 60_000 + i, 12 * Math.log(1000), 12 * Math.log(1000) ** 2)
        .run();
    }
    const { stub } = await setUpRoom();
    await reportGote(stub);
    await resign(stub);
    await withReviewStartFailing(async () => {
      for (let i = 0; i < 3; i++) await runDurableObjectAlarm(stub);
    });
    expect((await recordState(stub)).record_state).toBe(1);
    expect(await player(UID_A)).toMatchObject({ fp_state: FP_CANDIDATE, fp_lines: "away" });
    // 送り直せば始められる
    expect(await reportGote(stub)).toEqual({ ok: true });
    expect((await player(UID_B))?.rp_at).toBeGreaterThan(0);
    expect(await reports()).toHaveLength(1);
  });

  it("fails without leaving a mark when the report cannot be recorded, and accepts a resend", async () => {
    const { stub } = await setUpRoom();
    await env.RECORDS.exec("ALTER TABLE fairplay_report RENAME TO fairplay_report_off");
    try {
      await runInDurableObject(stub, async (instance) => {
        await expect(instance.report({ side: "sente", uid: UID_A })).rejects.toThrow();
      });
    } finally {
      await env.RECORDS.exec("ALTER TABLE fairplay_report_off RENAME TO fairplay_report");
    }
    expect(await reportGote(stub)).toEqual({ ok: true });
    expect(await reports()).toHaveLength(1);
  });

  it("limits reports per day, but not the resend of an accepted one", async () => {
    const stubs: DurableObjectStub<MatchRoom>[] = [];
    for (let i = 0; i < REPORT_DAILY_LIMIT; i++) {
      const { stub } = await setUpRoom();
      stubs.push(stub);
      expect(await reportGote(stub)).toEqual({ ok: true });
    }
    expect(await reportGote(stubs[REPORT_DAILY_LIMIT - 1])).toEqual({ ok: true });
    const { stub: extra } = await setUpRoom();
    expect(await reportGote(extra)).toMatchObject({ ok: false, error: { code: "report_limited" } });
    expect(await reports()).toHaveLength(REPORT_DAILY_LIMIT);
    // 断られた通報では再審査しない
    await resign(extra);
    await runDurableObjectAlarm(extra);
    expect((await player(UID_B))?.rp_at).toBeNull();
    // 別の人は通報でき、前の日の分は数えない
    expect(await extra.report({ side: "gote", uid: UID_B })).toEqual({ ok: true });
    await env.RECORDS.prepare("UPDATE fairplay_report SET reported_at = reported_at - 86400000 WHERE reporter_uid = ?1").bind(UID_A).run();
    expect(await reportGote(extra)).toEqual({ ok: true });
  });

  it("refuses friend matches, other people and the wrong seat", async () => {
    const { stub: friend } = await setUpRoom("invite");
    expect(await reportGote(friend)).toMatchObject({ ok: false, error: { code: "not_reportable" } });
    const { stub } = await setUpRoom();
    expect(await stub.report({ side: "sente", uid: UID_C })).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(await stub.report({ side: "gote", uid: UID_A })).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(await env.MATCH_ROOM.getByName("FPRPNOROOM").report({ side: "sente", uid: UID_A })).toMatchObject({
      ok: false,
      error: { code: "not_found" },
    });
    expect(await reports()).toEqual([]);
  });

  it("does not start a review for restricted players, during a review, or before the gap has passed", async () => {
    const start = async (values: Parameters<typeof seedPlayer>[1]) => {
      await env.DB.exec("DELETE FROM player_rating");
      await env.RECORDS.exec("DELETE FROM fairplay_report");
      await seedPlayer(UID_B, values);
      const { stub } = await setUpRoom();
      await reportGote(stub);
      await resign(stub);
      await runDurableObjectAlarm(stub);
      expect(await reports()).toHaveLength(1);
      return (await player(UID_B))!.rp_at;
    };
    expect(await start({ fp_state: FP_RESTRICTED })).toBeNull();
    expect(await start({ rp_at: 123 })).toBe(123);
    // この対局の1局が足されるので、前回から gap - 2 局ならまだ、gap - 1 局ならちょうど届く
    expect(await start({ wins: 100, rp_games: 100 - (RULE.gap - 2) })).toBeNull();
    expect(await start({ wins: 100, rp_games: 100 - (RULE.gap - 1) })).toBeGreaterThan(0);
    expect(await start({ fp_state: FP_CLEARED })).toBeGreaterThan(0);
  });

  it("wakes the scorer after each game of a player under review", async () => {
    await seedPlayer(UID_B, { rp_at: 123 });
    const before = await wakes(UID_B);
    const { stub } = await setUpRoom();
    await resign(stub);
    await runDurableObjectAlarm(stub);
    expect(await wakes(UID_B)).toBe(before + 1);
  });

  it("drops reports older than the record keeping period", async () => {
    const now = Date.now();
    const insert = env.RECORDS.prepare("INSERT INTO fairplay_report (room_code, reporter_uid, target_uid, reported_at) VALUES (?1, ?2, ?3, ?4)");
    await env.RECORDS.batch([
      insert.bind("OLD", UID_A, UID_B, now - RECORD_KEEP_MS - 1),
      insert.bind("NEW", UID_A, UID_B, now - RECORD_KEEP_MS + 1),
    ]);
    await pruneReports(env.RECORDS, now);
    expect((await reports()).map((r) => r.room_code)).toEqual(["NEW"]);
  });
});

describe("通報の API", () => {
  async function post(code: string, token?: string, method = "POST") {
    const res = await SELF.fetch(`https://example.com/api/rooms/${code}/report`, {
      method,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    return { status: res.status, json: await res.json<{ ok: boolean; error?: { code: string } }>() };
  }
  const tokenFor = (roomCode: string, side: "sente" | "gote", uid: string) =>
    signPlayerToken({ roomCode, side, uid, exp: Date.now() + 60_000 }, env.TOKEN_SECRET);

  it("accepts the player's own token and never returns the opponent's uid", async () => {
    const { code } = await setUpRoom();
    const res = await post(code, await tokenFor(code, "sente", UID_A));
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true });
    expect(await reports()).toHaveLength(1);
  });

  it("refuses requests without a token, with another room's token, and other methods", async () => {
    const { code } = await setUpRoom();
    const { code: other } = await setUpRoom();
    expect((await post(code)).status).toBe(401);
    expect((await post(code, await tokenFor(other, "sente", UID_A))).status).toBe(401);
    expect((await post(code, await tokenFor(code, "sente", UID_C))).status).toBe(403);
    expect((await post(code, await tokenFor(code, "sente", UID_A), "GET")).status).toBe(405);
    expect(await reports()).toEqual([]);
  });

  it("tells the daily limit apart from other failures", async () => {
    const now = Date.now();
    const insert = env.RECORDS.prepare("INSERT INTO fairplay_report (room_code, reporter_uid, target_uid, reported_at) VALUES (?1, ?2, ?3, ?4)");
    await env.RECORDS.batch(Array.from({ length: REPORT_DAILY_LIMIT }, (_, i) => insert.bind(`FULL${i}`, UID_A, UID_B, now)));
    const { code } = await setUpRoom();
    const limited = await post(code, await tokenFor(code, "sente", UID_A));
    expect([limited.status, limited.json.error?.code]).toEqual([429, "report_limited"]);
    const { code: friend } = await setUpRoom("invite");
    const refused = await post(friend, await tokenFor(friend, "gote", UID_B));
    expect([refused.status, refused.json.error?.code]).toEqual([409, "not_reportable"]);
  });
});

// ---- 採点の Worker（scorer.ts） ------------------------------------------------------

describe("採点の Worker での再審査", () => {
  /** 40手の対局。後手の13手目以降の手は14手で、1手目は採点から除く */
  const MOVES = Array.from({ length: 40 }, (_, i) => `m${i}`);
  const SCORED = 13;
  const need = Math.ceil(RULE.moves / SCORED);

  async function seedGame(index: number, opts: { score2?: number; away?: number } = {}) {
    const code = `RV${String(index).padStart(3, "0")}`;
    const endedAt = Date.now() - 1000 * index;
    await env.RECORDS.batch([
      env.RECORDS.prepare(
        `INSERT INTO fairplay_game (uid, room_code, ended_at, side, score2, moves, away_moves, think_ms, away_ms, ln_sum, ln_sq)
         VALUES (?1, ?2, ?3, 1, ?4, 20, ?5, 20000, 0, 0, 0)`,
      ).bind(UID_B, code, endedAt, opts.score2 ?? 0, opts.away ?? 0),
      env.RECORDS.prepare(
        `INSERT INTO online_game_record (room_code, ended_at, sente_uid, gote_uid, moves, ply_ms, ply_away, ply_away_ms)
         VALUES (?1, ?2, 'other', ?3, ?4, '', ?5, '')`,
      ).bind(code, endedAt, UID_B, MOVES.join(" "), MOVES.map(() => (opts.away ? 1 : 0)).join(",")),
    ]);
  }

  function deps(loss: number, overrides: Partial<ScorerDeps> = {}) {
    let calls = 0;
    const d: ScorerDeps = {
      db: env.DB,
      records: env.RECORDS,
      config: CONFIG,
      report: RULE,
      now: Date.now(),
      score: async () => {
        calls += 1;
        return Array.from({ length: SCORED + 1 }, (_, j) => (j === 0 ? null : loss));
      },
      attempts: { bump: async () => 0, clear: () => {} },
      ...overrides,
    };
    return { d, calls: () => calls };
  }

  async function settle(d: ScorerDeps): Promise<string> {
    for (let i = 0; i < 20; i++) {
      const result = await processCandidate(d, UID_B);
      if (result !== "scored") return result;
    }
    throw new Error("did not settle");
  }
  const details = async () => JSON.parse((await player(UID_B))!.fp_detail ?? "[]") as Record<string, unknown>[];

  it("restricts on the average alone, keeping the previous state", async () => {
    await seedPlayer(UID_B, { wins: 40, fp_state: FP_CLEARED, rp_at: 5 });
    await env.DB.prepare("UPDATE player_rating SET fp_judged_at = 77, fp_detail = '[{\"line\":\"away\"}]'").run();
    for (let i = 0; i < need + 1; i++) await seedGame(i);
    const { d, calls } = deps(RULE.avg);
    expect(await settle(d)).toBe("decided");
    expect(calls()).toBe(need);
    expect(await player(UID_B)).toMatchObject({ fp_state: FP_RESTRICTED, fp_judged_at: d.now, rp_at: null, rp_games: 40 });
    expect(await details()).toEqual([
      { line: "away" },
      expect.objectContaining({ line: "report", rule: "avg", games: need, avg: RULE.avg, prevState: FP_CLEARED, prevJudgedAt: 77 }),
    ]);
  });

  it("leaves the state alone when the average is above the line", async () => {
    for (const state of [FP_NONE, FP_CLEARED]) {
      await env.DB.exec("DELETE FROM player_rating");
      await env.RECORDS.exec("DELETE FROM fairplay_game");
      await env.RECORDS.exec("DELETE FROM online_game_record");
      await seedPlayer(UID_B, { wins: 7, fp_state: state, rp_at: 5 });
      for (let i = 0; i < need; i++) await seedGame(i, { away: 20, score2: 2 });
      expect(await settle(deps(RULE.avg + 1).d)).toBe("decided");
      expect(await player(UID_B)).toMatchObject({ fp_state: state, fp_judged_at: null, rp_at: null, rp_games: 7 });
      expect(await details()).toEqual([expect.objectContaining({ line: "report", rule: "clear" })]);
    }
  });

  it("waits for more games and resumes from the scored ones", async () => {
    await seedPlayer(UID_B, { rp_at: 5 });
    for (let i = 1; i < need; i++) await seedGame(i);
    expect(await settle(deps(0).d)).toBe("wait");
    expect(await player(UID_B)).toMatchObject({ fp_state: FP_NONE, rp_at: 5, rp_games: null, fp_detail: null });
    await seedGame(0);
    const { d, calls } = deps(0);
    expect(await settle(d)).toBe("decided");
    expect(calls()).toBe(1);
    expect((await player(UID_B))?.fp_state).toBe(FP_RESTRICTED);
  });

  it("does not review while the rule is missing, and keeps the player waiting", async () => {
    await seedPlayer(UID_B, { rp_at: 5 });
    for (let i = 0; i < need; i++) await seedGame(i);
    const { d, calls } = deps(0, { report: null });
    expect(await settle(d)).toBe("gone");
    expect(calls()).toBe(0);
    expect(await player(UID_B)).toMatchObject({ fp_state: FP_NONE, rp_at: 5 });
  });

  it("goes on with the review while the automatic judging waits for games", async () => {
    // noaway は勝った対局だけを使うので、負けた対局しか無い間は待ち続ける
    await seedPlayer(UID_B, { wins: 9, fp_state: FP_CANDIDATE, fp_lines: "noaway", rp_at: 5 });
    for (let i = 0; i < need; i++) await seedGame(i, { score2: 0 });
    expect(await settle(deps(RULE.avg + 1).d)).toBe("wait");
    expect(await player(UID_B)).toMatchObject({ fp_state: FP_CANDIDATE, fp_lines: "noaway", rp_at: null, rp_games: 9 });
    expect(await details()).toEqual([expect.objectContaining({ line: "report", rule: "clear" })]);
  });

  it("keeps the undecided automatic lines when the review restricts", async () => {
    await seedPlayer(UID_B, { fp_state: FP_CANDIDATE, fp_lines: "noaway", rp_at: 5 });
    for (let i = 0; i < need; i++) await seedGame(i, { score2: 0 });
    expect(await settle(deps(RULE.avg).d)).toBe("decided");
    expect(await player(UID_B)).toMatchObject({ fp_state: FP_RESTRICTED, fp_lines: "noaway", rp_at: null });
    expect(await details()).toEqual([expect.objectContaining({ line: "report", rule: "avg", prevState: FP_CANDIDATE })]);
  });

  it("moves on to the review after the automatic judging clears the player", async () => {
    await seedPlayer(UID_B, { fp_state: FP_CANDIDATE, fp_lines: "away", rp_at: 5 });
    // away は画面を離れた1局だけで「制限しない」に決まり、再審査は残りの対局も採点する
    await seedGame(0, { away: 20 });
    for (let i = 1; i < need + 1; i++) await seedGame(i);
    let first = true;
    const { d } = deps(0, {
      score: async () => {
        const loss = first ? 100 : 0;
        first = false;
        return Array.from({ length: SCORED + 1 }, () => loss);
      },
    });
    expect(100 * SCORED).toBeGreaterThan(RULE.avg * RULE.moves);
    expect(await settle(d)).toBe("decided");
    expect(await player(UID_B)).toMatchObject({ fp_state: FP_CLEARED, fp_lines: null, rp_at: null });
    expect((await details()).map((x) => x.line)).toEqual(["away", "report"]);
  });

  it("ends the review when the automatic judging restricts the player", async () => {
    await seedPlayer(UID_B, { fp_state: FP_CANDIDATE, fp_lines: "away", rp_at: 5 });
    for (let i = 0; i < need; i++) await seedGame(i, { away: 20, score2: 2 });
    expect(await settle(deps(0).d)).toBe("decided");
    expect(await player(UID_B)).toMatchObject({ fp_state: FP_RESTRICTED, fp_lines: null, rp_at: null, rp_games: null });
    expect((await details()).map((x) => x.line)).toEqual(["away"]);
  });

  it("does not overwrite a restriction made by hand while scoring, and drops the review", async () => {
    await seedPlayer(UID_B, { rp_at: 5 });
    for (let i = 0; i < need; i++) await seedGame(i);
    const { d } = deps(500);
    await processCandidate(d, UID_B);
    await env.DB.prepare("UPDATE player_rating SET fp_state = ?1, fp_judged_at = 9 WHERE uid = ?2").bind(FP_RESTRICTED, UID_B).run();
    expect(await settle(d)).toBe("gone");
    expect(await player(UID_B)).toMatchObject({ fp_state: FP_RESTRICTED, fp_judged_at: 9, rp_at: null, fp_detail: null });
  });

  /** 対局の一覧を読む直前に、別の書き込みが入る */
  function recordsWith(write: string): D1Database {
    return {
      prepare: (sql: string) => ({
        bind: (...values: unknown[]) => ({
          all: async () => {
            await env.DB.exec(write);
            return env.RECORDS.prepare(sql).bind(...values).all();
          },
        }),
      }),
    } as unknown as D1Database;
  }

  it("reads again when the player was restricted between reading and writing", async () => {
    await seedPlayer(UID_B, { rp_at: 5 });
    for (let i = 0; i < need; i++) await seedGame(i);
    const { d } = deps(0);
    for (let i = 0; i < need; i++) await processCandidate(d, UID_B);
    const records = recordsWith(`UPDATE player_rating SET fp_state = ${FP_RESTRICTED}, fp_judged_at = 9`);
    expect(await processCandidate({ ...d, records }, UID_B)).toBe("changed");
    expect(await player(UID_B)).toMatchObject({ fp_state: FP_RESTRICTED, fp_judged_at: 9, fp_detail: null });
  });

  it("keeps a review that starts while the automatic judging is being written", async () => {
    await seedPlayer(UID_B, { fp_state: FP_CANDIDATE, fp_lines: "away" });
    await seedGame(0, { away: 20 });
    const { d } = deps(500);
    await processCandidate(d, UID_B);
    const records = recordsWith("UPDATE player_rating SET rp_at = 5");
    expect(await processCandidate({ ...d, records }, UID_B)).toBe("changed");
    expect(await player(UID_B)).toMatchObject({ fp_state: FP_CANDIDATE, rp_at: 5 });
  });
});
