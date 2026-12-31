// SPDX-License-Identifier: GPL-3.0-only

// ソフト指しの自動制限の1段目と、並ぶときの効き方。数え方（gameMetrics）、線の判定（detectLines）の境界、
// 終局で fairplay_game に二重に足さないこと、候補への切り替えと採点の Worker への知らせ、
// 制限中の人が誰とも組まれないこと、設定が無ければ何もしないことを確かめる。
// 線と基準の数値は test/fixtures/fairplay-config.json の架空の値（本物は秘密の設定値でリポジトリに置かない）。

import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import fixture from "./fixtures/fairplay-config.json";
import {
  detectLines,
  FP_CANDIDATE,
  FP_CLEARED,
  FP_NONE,
  FP_RESTRICTED,
  gameMetrics,
  isRestricted,
  parseLineConfig,
  parseLines,
  windowStats,
  type WindowSums,
} from "../src/worker/fairplay";
import { saveGameRecord, type GameRecord } from "../src/worker/game_record";
import { choosePair, outcomeOf, ratingBand, RESTRICTED_BAND } from "../src/worker/matchmaker";
import { START_RANK } from "../src/worker/rating";
import { stopClock } from "./stop-clock";

const CONFIG = parseLineConfig(JSON.stringify(fixture))!;
const UID_A = "aaaaaaaa-1111-4111-8111-111111111111";
const UID_B = "bbbbbbbb-2222-4222-8222-222222222222";

type ScorerStub = { wakes(uid: string): Promise<number>; config(): Promise<string | null> };
const scorer = () => env.FAIRPLAY.getByName("global") as unknown as ScorerStub;

/** 範囲の合計を、局ごとの値（数えた手・離れた手・考えた時間・離れた時間・勝ち2/引き分け1/負け0）から作る */
function sums(
  games: { n: number; a: number; tm: number; am: number; s2: number; ms?: number }[],
  fresh = 0,
): WindowSums {
  const out: WindowSums = { k: 0, s2: 0, n: 0, a: 0, tm: 0, am: 0, sl: 0, sl2: 0, fresh };
  for (const g of games) {
    out.k += 1;
    out.s2 += g.s2;
    out.n += g.n;
    out.a += g.a;
    out.tm += g.tm;
    out.am += g.am;
    // 毎手同じ時間なら、ばらつきは0
    const ln = Math.log(Math.max(g.ms ?? 1000, 100));
    out.sl += ln * g.n;
    out.sl2 += ln * ln * g.n;
  }
  return out;
}

/** 毎手画面を離れて勝つ局（離れ率1・離れ時間率1） */
const awayWin = { n: 12, a: 12, tm: 12_000, am: 12_000, s2: 2 };
/** 画面を離れずに勝つ局 */
const stayWin = { n: 12, a: 0, tm: 12_000, am: 0, s2: 2 };

beforeEach(async () => {
  await env.RECORDS.exec("DELETE FROM online_game_record");
  await env.RECORDS.exec("DELETE FROM fairplay_game");
  await env.DB.exec("DELETE FROM rated_game");
  await env.DB.exec("DELETE FROM player_rating");
});

describe("設定", () => {
  it("does nothing without a config, and ignores a broken one", () => {
    expect(parseLineConfig(undefined)).toBeNull();
    expect(parseLineConfig("")).toBeNull();
    expect(parseLineConfig("{not json")).toBeNull();
    const { away: _away, ...missing } = fixture;
    expect(parseLineConfig(JSON.stringify(missing))).toBeNull();
    expect(parseLineConfig(JSON.stringify(fixture))?.minGames).toBe(fixture.minGames);
  });

  it("restricts only with a config, and lifts restrictions judged before releaseBefore", () => {
    const now = 1_800_000_000_000;
    expect(isRestricted(null, FP_RESTRICTED, now)).toBe(false);
    expect(isRestricted(CONFIG, FP_RESTRICTED, now)).toBe(true);
    expect(isRestricted(CONFIG, FP_CANDIDATE, now)).toBe(false);
    expect(isRestricted(CONFIG, FP_CLEARED, now)).toBe(false);
    const released = { ...CONFIG, releaseBefore: now + 1 };
    expect(isRestricted(released, FP_RESTRICTED, now)).toBe(false);
    expect(isRestricted(released, FP_RESTRICTED, now + 1)).toBe(true);
  });

  it("reads the remaining lines and drops unknown names", () => {
    expect(parseLines("noaway,partial")).toEqual(["noaway", "partial"]);
    expect(parseLines("away,bogus")).toEqual(["away"]);
    expect(parseLines(null)).toEqual([]);
  });
});

describe("1局×1人の値", () => {
  it("skips the very first move and plies whose screen values never arrived", () => {
    // 0手目（先手の初手）は数えない。2手目は値が届かなかった（-）。4手目は画面を離れた
    const m = gameMetrics("5000,800,3000,900,50,700", "1,0,-,0,2,0", "4000,0,-,0,30,0", 0);
    expect(m).toMatchObject({ moves: 1, awayMoves: 1, thinkMs: 50, awayMs: 30 });
    // 100ms 未満は 100ms として対数をとる
    expect(m.lnSum).toBeCloseTo(Math.log(100));
    const gote = gameMetrics("5000,800,3000,900,50,700", "1,0,-,0,2,0", "4000,0,-,0,30,0", 1);
    expect(gote).toMatchObject({ moves: 3, awayMoves: 0, thinkMs: 2400, awayMs: 0 });
  });

  it("computes rates as ratios of totals and the spread as a population SD of log times", () => {
    const s = windowStats({ k: 2, s2: 3, n: 4, a: 1, tm: 4000, am: 500, sl: 0, sl2: 4, fresh: 0 })!;
    expect(s.awayRate).toBe(0.25);
    expect(s.awayTimeRate).toBe(0.125);
    expect(s.winRate).toBe(0.75);
    expect(s.wins).toBe(1.5);
    expect(s.spread).toBe(1);
    // 数えた手が無い・考えた時間が0の範囲は判定しない
    expect(windowStats({ k: 3, s2: 6, n: 0, a: 0, tm: 0, am: 0, sl: 0, sl2: 0, fresh: 0 })).toBeNull();
  });
});

describe("1段目の線", () => {
  const recentOf = (all: WindowSums) => all;

  it("checks the cumulative window only once minGames are in", () => {
    const short = sums(Array(CONFIG.minGames - 1).fill(awayWin));
    expect(detectLines(CONFIG, short, recentOf(short))).toEqual([]);
    const enough = sums(Array(CONFIG.minGames).fill(awayWin));
    expect(detectLines(CONFIG, enough, recentOf(enough))).toEqual(["away"]);
  });

  it("checks the recent window only once recentGames are in", () => {
    // 累計は勝率が足りず当たらない。直近の範囲として当たる値を渡しても、局数が足りないうちは見ない
    const losing = { ...awayWin, s2: 0 };
    const recent = sums(Array(CONFIG.recentGames).fill(awayWin));
    const cumBefore = sums(Array(CONFIG.recentGames - 1).fill(losing));
    expect(cumBefore.k).toBeGreaterThanOrEqual(CONFIG.minGames);
    expect(detectLines(CONFIG, cumBefore, recent)).toEqual([]);
    const cum = sums(Array(CONFIG.recentGames).fill(losing));
    expect(detectLines(CONFIG, cum, null)).toEqual([]);
    expect(detectLines(CONFIG, cum, recent)).toEqual(["away"]);
  });

  it("tells the away, no-away and partly-away lines apart", () => {
    const stay = sums(Array(CONFIG.minGames).fill(stayWin));
    expect(detectLines(CONFIG, stay, stay)).toEqual(["noaway"]);
    // 考えた時間がばらつく人は画面を離れない型に入らない
    const varied = sums([...Array(CONFIG.minGames - 1).fill(stayWin), { ...stayWin, ms: 20_000 }]);
    expect(detectLines(CONFIG, varied, varied)).toEqual([]);
    // 時々だけ離れる（離れ率が partial の範囲）
    const some = { n: 12, a: 4, tm: 12_000, am: 2_000, s2: 2, ms: 1000 };
    const partial = sums(Array(CONFIG.minGames).fill(some));
    expect(windowStats(partial)!.awayRate).toBeGreaterThanOrEqual(CONFIG.partial.awayRateMin);
    expect(detectLines(CONFIG, partial, partial)).toContain("partial");
    // 数えた手が足りなければ画面を離れる型に入らない
    const few = sums(Array(CONFIG.minGames).fill({ ...awayWin, n: 1, a: 1, tm: 1000, am: 1000 }));
    expect(detectLines(CONFIG, few, few)).not.toContain("away");
  });

  it("checks the early line only for a new number at exactly early.games games", () => {
    const games = CONFIG.early.games;
    const first = sums(Array(games).fill(awayWin), 1);
    expect(detectLines(CONFIG, first, first)).toContain("early");
    // 新しい番号でない
    const notFresh = sums(Array(games).fill(awayWin), 0);
    expect(detectLines(CONFIG, notFresh, notFresh)).not.toContain("early");
    // 局数が違う
    const later = sums(Array(games + 1).fill(awayWin), 1);
    expect(detectLines(CONFIG, later, later)).not.toContain("early");
  });
});

function record(roomCode: string, overrides: Partial<GameRecord> = {}): GameRecord {
  return {
    roomCode,
    startedAt: 1,
    endedAt: Date.now(),
    senteUid: UID_A,
    goteUid: UID_B,
    winner: "sente",
    resultReason: "resign",
    moves: ["7g7f", "3c3d", "2g2f", "8c8d"],
    plyMs: "5000,1200,800,2000",
    plyAway: "0,1,1,0",
    plyAwayMs: "0,900,500,0",
    senteDevice: "pc",
    goteDevice: "pc",
    senteRatingAfter: null,
    senteRatingDelta: null,
    goteRatingAfter: null,
    goteRatingDelta: null,
    senteRank: null,
    goteRank: null,
    ...overrides,
  };
}

type FairplayRow = { uid: string; side: number; score2: number; moves: number; away_moves: number; fresh: number };

async function fairplayRows(): Promise<FairplayRow[]> {
  const { results } = await env.RECORDS.prepare(
    "SELECT uid, side, score2, moves, away_moves, fresh FROM fairplay_game ORDER BY uid, ended_at",
  ).all<FairplayRow>();
  return results;
}

describe("終局で足す値", () => {
  it("adds one row per player and never twice for the same room", async () => {
    const now = Date.now();
    await saveGameRecord(env.RECORDS, record("FPG0000001", { senteFresh: true }), now);
    await saveGameRecord(env.RECORDS, record("FPG0000001", { senteFresh: true }), now);
    const rows = await fairplayRows();
    expect(rows).toEqual([
      { uid: UID_A, side: 0, score2: 2, moves: 1, away_moves: 1, fresh: 1 },
      { uid: UID_B, side: 1, score2: 0, moves: 2, away_moves: 1, fresh: 0 },
    ]);
  });

  it("returns the cumulative and recent windows read in the same batch", async () => {
    const now = Date.now();
    for (let i = 0; i < 3; i++) {
      await saveGameRecord(env.RECORDS, record(`FPG000010${i}`, { endedAt: now - 1000 * (3 - i) }), now);
    }
    const saved = await saveGameRecord(env.RECORDS, record("FPG0000110", { winner: "draw" }), now, {
      windows: { recentGames: 2, sente: true, gote: false },
    });
    expect(saved.gote).toBeNull();
    expect(saved.sente!.cum).toMatchObject({ k: 4, s2: 7, n: 4, a: 4 });
    expect(saved.sente!.recent).toMatchObject({ k: 2, s2: 3 });
  });

  it("drops rows older than the record keeping period", async () => {
    const now = Date.now();
    await saveGameRecord(env.RECORDS, record("FPG0000201", { endedAt: now - 10_000 }), now - 10_000);
    await saveGameRecord(env.RECORDS, record("FPG0000202"), now, { keepMs: 5_000 });
    const { results } = await env.RECORDS.prepare("SELECT room_code FROM fairplay_game").all<{ room_code: string }>();
    expect(new Set(results.map((r) => r.room_code))).toEqual(new Set(["FPG0000202"]));
  });
});

// ---- 対局部屋から ----------------------------------------------------------------

const SENTE_76 = { type: "move" as const, fromX: 2, fromY: 6, toX: 2, toY: 5 };
const GOTE_34 = { type: "move" as const, fromX: 6, fromY: 2, toX: 6, toY: 3 };
let roomSeq = 0;

/** だれかと対戦の1局を指して先手が投了し（後手の勝ち）、記録の保存まで進める */
async function playGame(): Promise<string> {
  roomSeq += 1;
  const code = `FPRM${String(roomSeq).padStart(6, "0")}`;
  const stub = env.MATCH_ROOM.getByName(code);
  const created = await stub.createRoom({
    roomCode: code,
    uid: UID_A,
    displayName: null,
    sidePref: "sente",
    tcType: "per_move",
    tcSeconds: 30,
    matchType: "matchmaking",
    bestRank: START_RANK,
    device: "pc",
  });
  if (!created.ok) throw new Error("createRoom failed");
  const joined = await stub.join({ uid: UID_B, displayName: null, bestRank: START_RANK, device: "pc" });
  if (!joined.ok) throw new Error("join failed");
  const first = await stub.submitMove({ side: "sente", uid: UID_A, expectedRevision: 0, move: SENTE_76, away: 0, awayMs: 0 });
  if (!first.ok) throw new Error("move failed");
  const second = await stub.submitMove({
    side: "gote",
    uid: UID_B,
    expectedRevision: first.match.revision,
    move: GOTE_34,
    away: 1,
    awayMs: 900,
  });
  if (!second.ok) throw new Error("move failed");
  const resigned = await stub.resign({ side: "sente", uid: UID_A, expectedRevision: null });
  if (!resigned.ok) throw new Error("resign failed");
  await runDurableObjectAlarm(stub);
  return code;
}

/** 過去の局を fairplay_game に直接入れる（後手の UID_B が毎手画面を離れて勝った局） */
async function seedAwayWins(uid: string, count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    await env.RECORDS.prepare(
      `INSERT INTO fairplay_game (uid, room_code, ended_at, side, score2, moves, away_moves, think_ms, away_ms, ln_sum, ln_sq)
       VALUES (?1, ?2, ?3, 1, 2, 12, 12, 12000, 12000, ?4, ?5)`,
    )
      .bind(uid, `SEED${uid.slice(0, 4)}${i}`, Date.now() - 60_000 + i, 12 * Math.log(1000), 12 * Math.log(1000) ** 2)
      .run();
  }
}

async function fpState(uid: string): Promise<{ fp_state: number; fp_lines: string | null; fp_at: number | null } | null> {
  return env.DB.prepare("SELECT fp_state, fp_lines, fp_at FROM player_rating WHERE uid = ?1")
    .bind(uid)
    .first();
}

describe("候補への切り替え", () => {
  stopClock();

  it("marks the fresh flag only on a new number's first game", async () => {
    await playGame();
    expect((await fairplayRows()).map((r) => r.fresh)).toEqual([1, 1]);
    await playGame();
    expect((await fairplayRows()).map((r) => r.fresh)).toEqual([1, 0, 1, 0]);
  });

  it("makes a player a candidate when a line hits, and wakes the scorer once per game", async () => {
    await seedAwayWins(UID_B, CONFIG.minGames - 1);
    const before = await scorer().wakes(UID_B);
    await playGame();
    const state = await fpState(UID_B);
    expect(state).toMatchObject({ fp_state: FP_CANDIDATE, fp_lines: "away" });
    expect(state!.fp_at).toBeGreaterThan(0);
    expect(await scorer().wakes(UID_B)).toBe(before + 1);
    // 基準は将棋Webの設定をそのまま渡す（採点の Worker に秘密の設定値を置かない）
    expect(JSON.parse((await scorer().config())!)).toEqual(fixture);
    // 負けた先手は候補にならない
    expect((await fpState(UID_A))?.fp_state).toBe(FP_NONE);

    // 候補のあいだは、終局のたびに知らせる（線を計算し直して候補を上書きはしない）
    await playGame();
    expect(await scorer().wakes(UID_B)).toBe(before + 2);
    expect(await fpState(UID_B)).toMatchObject({ fp_state: FP_CANDIDATE, fp_lines: "away", fp_at: state!.fp_at });
  });

  it("never turns a judged player back into a candidate", async () => {
    await playGame();
    for (const fp of [FP_CLEARED, FP_RESTRICTED]) {
      await env.DB.prepare("UPDATE player_rating SET fp_state = ?1 WHERE uid = ?2").bind(fp, UID_B).run();
      await seedAwayWins(UID_B, CONFIG.minGames);
      const before = await scorer().wakes(UID_B);
      await playGame();
      expect((await fpState(UID_B))?.fp_state).toBe(fp);
      expect(await scorer().wakes(UID_B)).toBe(before);
      await env.RECORDS.exec("DELETE FROM fairplay_game");
    }
  });

  it("keeps the room's own state (fp_meta) for the record step", async () => {
    const code = await playGame();
    const meta = await runInDurableObject(env.MATCH_ROOM.getByName(code), (_i, state) =>
      state.storage.sql.exec<{ fp_meta: string | null }>("SELECT fp_meta FROM match WHERE id = 1").one(),
    );
    expect(JSON.parse(meta.fp_meta!)).toEqual({
      sente: { games: 0, fpState: FP_NONE, reviewing: false },
      gote: { games: 0, fpState: FP_NONE, reviewing: false },
    });
  });
});

// ---- 並ぶとき ----------------------------------------------------------------------

describe("制限中の人は組まない", () => {
  it("skips restricted seekers in pairing", () => {
    const now = 10_000;
    expect(choosePair([{ queuedAt: 0, rating: 1500, restricted: true }, { queuedAt: 1, rating: 1500 }], now)).toBeNull();
    expect(choosePair([{ queuedAt: 0, rating: 1500 }, { queuedAt: 1, rating: 1500, restricted: true }], now)).toBeNull();
    expect(
      choosePair(
        [
          { queuedAt: 0, rating: 1500, restricted: true },
          { queuedAt: 1, rating: 1500 },
          { queuedAt: 2, rating: 1500 },
        ],
        now,
      ),
    ).toEqual([1, 2]);
  });

  it("counts restricted seekers in their own band", () => {
    expect(ratingBand(RESTRICTED_BAND)).toBe("restricted");
    expect(outcomeOf(Date.now(), RESTRICTED_BAND, Date.now(), "bot").band).toBe("restricted");
  });

  async function connect(uid: string) {
    const res = await SELF.fetch(`https://example.com/api/match/ws?uid=${uid}&v=2`, {
      headers: { Upgrade: "websocket", "CF-Connecting-IP": `10.9.0.${uid.charCodeAt(0)}` },
    });
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    const types: string[] = [];
    ws.accept();
    ws.addEventListener("message", (event) => {
      if (typeof event.data === "string" && event.data !== "pong") types.push((JSON.parse(event.data) as { type: string }).type);
    });
    return { ws, types };
  }

  async function until(predicate: () => boolean): Promise<void> {
    const start = Date.now();
    while (!predicate()) {
      if (Date.now() - start > 10_000) throw new Error("timeout");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  it("leaves a restricted player waiting alone until the COM fallback, counted as restricted", async () => {
    await env.DB.prepare(
      "INSERT INTO player_rating (uid, rating, best_rank, updated_at, fp_state, fp_judged_at) VALUES (?1, 1000, ?2, ?3, ?4, ?3)",
    )
      .bind(UID_A, START_RANK, Date.now(), FP_RESTRICTED)
      .run();
    const a = await connect(UID_A);
    await until(() => a.types.includes("queued"));
    const b = await connect(UID_B);
    await until(() => b.types.includes("queued"));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(a.types).not.toContain("matched");
    expect(b.types).not.toContain("matched");

    const mm = env.MATCHMAKER.getByName("global");
    await runInDurableObject(mm, (_instance, state) => {
      for (const ws of state.getWebSockets()) {
        const att = ws.deserializeAttachment() as Record<string, unknown>;
        ws.serializeAttachment({ ...att, queuedAt: Date.now() - 61_000 });
      }
    });
    await runDurableObjectAlarm(mm);
    await until(() => a.types.includes("bot") && b.types.includes("bot"));
    const start = Date.now();
    let bands: { band: string; n: number }[] = [];
    while (Date.now() - start < 10_000) {
      bands = (
        await env.DB.prepare("SELECT band, SUM(n) AS n FROM queue_outcome WHERE result = 'bot' GROUP BY band ORDER BY band").all<{
          band: string;
          n: number;
        }>()
      ).results;
      if (bands.length === 2) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(bands).toEqual([
      { band: "kyu", n: 1 },
      { band: "restricted", n: 1 },
    ]);
  });
});
