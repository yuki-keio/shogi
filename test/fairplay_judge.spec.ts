// SPDX-License-Identifier: GPL-3.0-only

// ソフト指しの自動制限の2段目（判定の計算）と、採点の Worker の中身（候補を1人見て判定・採点する）。
// エンジンは使わず、採点の結果を決め打ちで渡す。基準は test/fixtures/fairplay-config.json の架空の値。

import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import fixture from "./fixtures/fairplay-config.json";
import { FP_CANDIDATE, FP_CLEARED, FP_RESTRICTED } from "../src/worker/fairplay";
import {
  bootstrapPositive,
  decodeScored,
  encodeScored,
  judgeLine,
  parseJudgeConfig,
  type JudgeGame,
  type ScoredMove,
} from "../src/worker/fairplay_judge";
import { internalFromDisplay } from "../src/worker/rating";
import { processCandidate, type ScorerDeps } from "../src/fairplay/scorer";
import { SCORER_VERSION } from "../src/fairplay/score";

const CONFIG = parseJudgeConfig(JSON.stringify(fixture))!;
const J = fixture.judge;
const LOW = 1500;

let seq = 0;
/** 採点済みの局。losses は採点した手の損、away はその手で画面を離れたか */
function game(losses: number[], opts: { away?: (boolean | null)[]; score2?: number; awayGame?: boolean } = {}): JudgeGame {
  seq += 1;
  const scored: ScoredMove[] = losses.map((loss, i) => ({ loss, away: opts.away?.[i] ?? false }));
  const awayGame = opts.awayGame ?? true;
  return { roomCode: `G${seq}`, score2: opts.score2 ?? 2, moves: 10, awayMoves: awayGame ? 10 : 0, scored };
}

const fill = (n: number, loss: number) => Array<number>(n).fill(loss);

describe("設定", () => {
  it("does not judge without a complete judge section", () => {
    expect(parseJudgeConfig(undefined)).toBeNull();
    const { judge: _judge, ...noJudge } = fixture;
    expect(parseJudgeConfig(JSON.stringify(noJudge))).toBeNull();
    expect(CONFIG.away.moves).toBe(J.away.moves);
  });
});

describe("平均と最善に近い手の割合の基準", () => {
  it("restricts once the move count is reached with a low average, counting whole games", () => {
    const per = Math.ceil(J.away.moves / 3);
    const d = judgeLine(CONFIG, "away", LOW, [game(fill(per, J.away.avg)), game(fill(per, 0)), game(fill(per, J.away.avg))]);
    expect(d.kind).toBe("restrict");
    if (d.kind !== "restrict") return;
    expect(d.detail).toMatchObject({ line: "away", rule: "avg", games: 3, moves: per * 3 });
  });

  it("restricts on the share of near-best moves when the average is pulled up by a few blunders", () => {
    const n = J.away.moves;
    const blunders = Math.floor(n * (1 - J.near.share));
    const losses = [...fill(n - blunders, 0), ...fill(blunders, 500)];
    expect(losses.reduce((a, b) => a + b, 0) / n).toBeGreaterThan(J.away.avg);
    const d = judgeLine(CONFIG, "away", LOW, [game(losses)]);
    expect(d.kind === "restrict" && d.detail.rule).toBe("near");
  });

  it("clears when the move count is reached above the average", () => {
    const d = judgeLine(CONFIG, "away", LOW, [game(fill(J.away.moves, J.away.avg + J.near.loss + 1))]);
    expect(d.kind === "clear" && d.detail.rule).toBe("clear");
  });

  it("stops early when even perfect remaining moves could not reach the line", () => {
    const d = judgeLine(CONFIG, "away", LOW, [game(fill(3, 500)), { ...game([]), scored: null }]);
    expect(d.kind === "clear" && d.detail.rule).toBe("hopeless");
  });

  it("asks for the newest unscored eligible game, skipping games the line does not use", () => {
    const notAway = { ...game([], { awayGame: false }), scored: null };
    const unscored = { ...game([]), scored: null };
    const d = judgeLine(CONFIG, "away", LOW, [notAway, game(fill(2, 0)), unscored]);
    expect(d).toEqual({ kind: "score", roomCode: unscored.roomCode });
  });

  it("counts a game as away only when at least half of its counted moves were away", () => {
    const half = { roomCode: "HALF", score2: 2, moves: 10, awayMoves: 5, scored: null };
    const less = { roomCode: "LESS", score2: 2, moves: 10, awayMoves: 4, scored: null };
    expect(judgeLine(CONFIG, "away", LOW, [less, half])).toEqual({ kind: "score", roomCode: "HALF" });
    expect(judgeLine(CONFIG, "early", LOW, [less])).toEqual({ kind: "wait" });
  });

  it("waits for more games when the eligible games run out", () => {
    expect(judgeLine(CONFIG, "away", LOW, [game(fill(J.away.moves - 1, 0))])).toEqual({ kind: "wait" });
  });

  it("uses only won games for the no-away line", () => {
    const lost = game(fill(J.noaway.moves, 0), { score2: 0 });
    const won = game(fill(J.noaway.moves, J.noaway.avg + J.near.loss + 1));
    const d = judgeLine(CONFIG, "noaway", LOW, [lost, won]);
    expect(d.kind === "clear" && d.detail.games).toBe(1);
  });

  it("switches to the stricter rule for strong players, whatever the line", () => {
    const losses = fill(J.away.moves, J.top.avg + 1);
    expect(judgeLine(CONFIG, "away", LOW, [game(losses)]).kind).toBe("restrict");
    // 強い人は手数が足りないうちは決めず、平均も top.avg 以下でなければ制限しない
    expect(judgeLine(CONFIG, "away", J.top.rating, [game(losses)])).toEqual({ kind: "wait" });
    const d = judgeLine(CONFIG, "away", J.top.rating, [game(fill(J.top.moves, J.near.loss + 1))]);
    expect(d.kind).toBe("clear");
    const r = judgeLine(CONFIG, "partial", J.top.rating, [game(fill(J.top.moves, J.top.avg), { away: fill(J.top.moves, 1).map(() => true) })]);
    expect(r.kind === "restrict" && r.detail.rule).toBe("avg");
  });
});

describe("時々だけ画面を離れる型", () => {
  const P = J.partial;
  /** 離れた手 a 手（損 la）と離れなかった手 o 手（損 lo）の局 */
  const mixed = (a: number, la: number, o: number, lo: number) =>
    game([...fill(a, la), ...fill(o, lo)], { away: [...fill(a, 1).map(() => true), ...fill(o, 1).map(() => false)] });

  it("restricts when away moves are accurate, clearly better than the rest, and the gap holds up when resampled", () => {
    const per = Math.ceil(P.awayMoves / 2);
    const d = judgeLine(CONFIG, "partial", LOW, [mixed(per, 0, P.otherMoves, P.gap + 10), mixed(per, P.awayAvg, P.otherMoves, P.gap + P.awayAvg + 10)]);
    expect(d.kind).toBe("restrict");
    if (d.kind !== "restrict") return;
    expect(d.detail).toMatchObject({ rule: "gap", games: 2, awayMoves: per * 2, otherMoves: P.otherMoves * 2, boot: 1 });
  });

  it("clears when too few other moves are left to compare", () => {
    const d = judgeLine(CONFIG, "partial", LOW, [mixed(P.awayMoves, 0, P.otherMoves - 1, 300)]);
    expect(d.kind === "clear" && d.detail.rule).toBe("clear");
  });

  it("clears when the gap is too small", () => {
    const d = judgeLine(CONFIG, "partial", LOW, [mixed(P.awayMoves, 0, P.otherMoves, P.gap - 1)]);
    expect(d.kind).toBe("clear");
  });

  it("clears when the away moves themselves are not accurate enough, however large the gap", () => {
    const d = judgeLine(CONFIG, "partial", LOW, [mixed(P.awayMoves, P.awayAvg + 1, P.otherMoves, P.awayAvg + 1 + P.gap + 10)]);
    expect(d.kind === "clear" && d.detail.rule).toBe("clear");
  });

  it("clears when the gap comes from a single game and does not hold up when games are resampled", () => {
    // 差が出ているのは1局だけ（残りの局は離れた手も離れなかった手も損0）
    const games = [mixed(4, 0, 2, 300), mixed(3, 0, 2, 0), mixed(3, 0, 2, 0)];
    const d = judgeLine(CONFIG, "partial", LOW, games);
    expect(d.kind).toBe("clear");
    if (d.kind !== "clear") return;
    expect(d.detail.otherAvg! - d.detail.awayAvg!).toBeGreaterThanOrEqual(P.gap);
    expect(d.detail.boot).toBeLessThan(P.boot);
  });

  it("stops early when the away moves alone cannot reach the line", () => {
    const d = judgeLine(CONFIG, "partial", LOW, [mixed(2, 500, 3, 0), { ...game([]), scored: null }]);
    expect(d.kind === "clear" && d.detail.rule).toBe("hopeless");
  });

  it("looks at no more than maxGames games with away moves, then waits", () => {
    const games = Array.from({ length: P.maxGames + 1 }, () => mixed(1, 0, 1, 300));
    expect(judgeLine(CONFIG, "partial", LOW, games)).toEqual({ kind: "wait" });
  });

  it("resamples games with a fixed seed", () => {
    const perGame = [
      { an: 3, asum: 0, on: 3, osum: 300 },
      { an: 3, asum: 300, on: 3, osum: 0 },
    ];
    const ratio = bootstrapPositive(perGame);
    expect(ratio).toBeGreaterThan(0.2);
    expect(ratio).toBeLessThan(0.8);
    expect(bootstrapPositive(perGame)).toBe(ratio);
    expect(bootstrapPositive([])).toBe(0);
  });
});

describe("採点した手の保存の形", () => {
  it("round-trips losses with away flags and keeps excluded moves out", () => {
    const text = encodeScored([{ loss: 12, away: true }, null, { loss: 0, away: false }, { loss: 500, away: null }]);
    expect(text).toBe("12a,,0,500?");
    expect(decodeScored(text)).toEqual([
      { loss: 12, away: true },
      { loss: 0, away: false },
      { loss: 500, away: null },
    ]);
    expect(decodeScored("")).toEqual([]);
  });
});

// ---- 採点の Worker の中身（scorer.ts） ----------------------------------------------

const UID = "cccccccc-3333-4333-8333-333333333333";
/** 40手の対局。後手（1）の13手目以降の手は 13, 15, …, 39 手目の14手 */
const MOVES = Array.from({ length: 40 }, (_, i) => `m${i}`);
const OWN_MOVES = 14;

async function seedCandidate(lines: string, display = LOW): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO player_rating (uid, rating, best_rank, updated_at, fp_state, fp_lines, fp_at) VALUES (?1, ?2, 4, 0, ?3, ?4, 1)",
  )
    .bind(UID, internalFromDisplay(display), FP_CANDIDATE, lines)
    .run();
}

/** 後手で指した局。away = 画面を離れた手の数（13手目以降の本人の手の先頭から） */
async function seedGame(code: string, endedAt: number, opts: { score2?: number; away?: number; record?: boolean } = {}) {
  const away = opts.away ?? OWN_MOVES;
  const plyAway = MOVES.map((_, i) => (i % 2 === 1 && i >= 13 && (i - 13) / 2 < away ? "1" : "0")).join(",");
  await env.RECORDS.prepare(
    `INSERT INTO fairplay_game (uid, room_code, ended_at, side, score2, moves, away_moves, think_ms, away_ms, ln_sum, ln_sq)
     VALUES (?1, ?2, ?3, 1, ?4, 20, ?5, 20000, 20000, 0, 0)`,
  )
    .bind(UID, code, endedAt, opts.score2 ?? 2, away === OWN_MOVES ? 20 : away)
    .run();
  if (opts.record === false) return;
  await env.RECORDS.prepare(
    `INSERT INTO online_game_record (room_code, ended_at, sente_uid, gote_uid, moves, ply_ms, ply_away, ply_away_ms)
     VALUES (?1, ?2, 'other', ?3, ?4, '', ?5, '')`,
  )
    .bind(code, endedAt, UID, MOVES.join(" "), plyAway)
    .run();
}

function deps(loss: number | ((call: number) => number), overrides: Partial<ScorerDeps> = {}) {
  const tries = new Map<string, number>();
  const calls: { moves: number; side: number }[] = [];
  const d: ScorerDeps = {
    db: env.DB,
    records: env.RECORDS,
    config: CONFIG,
    report: null,
    now: Date.now(),
    score: async (moves, side) => {
      calls.push({ moves: moves.length, side });
      const value = typeof loss === "function" ? loss(calls.length) : loss;
      // 1手だけ採点から除いた形にする
      return Array.from({ length: OWN_MOVES }, (_, j) => (j === 0 ? null : value));
    },
    attempts: {
      bump: async (key) => {
        const n = tries.get(key) ?? 0;
        tries.set(key, n + 1);
        return n;
      },
      clear: (key) => {
        tries.delete(key);
      },
    },
    ...overrides,
  };
  return { d, calls, tries };
}

async function candidate() {
  return env.DB.prepare("SELECT fp_state, fp_lines, fp_judged_at, fp_detail FROM player_rating WHERE uid = ?1")
    .bind(UID)
    .first<{ fp_state: number; fp_lines: string | null; fp_judged_at: number | null; fp_detail: string | null }>();
}

async function runUntilSettled(d: ScorerDeps): Promise<string[]> {
  const results: string[] = [];
  for (let i = 0; i < 20; i++) {
    const r = await processCandidate(d, UID);
    results.push(r);
    if (r !== "scored") break;
  }
  return results;
}

describe("採点の Worker の中身", () => {
  beforeEach(async () => {
    await env.DB.exec("DELETE FROM player_rating");
    await env.RECORDS.exec("DELETE FROM fairplay_game");
    await env.RECORDS.exec("DELETE FROM online_game_record");
  });

  it("scores one game per call, newest first, and restricts when the line is met", async () => {
    await seedCandidate("away");
    const now = Date.now();
    for (let i = 0; i < 4; i++) await seedGame(`SC0${i}`, now - 1000 * i);
    const { d, calls } = deps(0);
    const results = await runUntilSettled(d);
    const scoredGames = Math.ceil(J.away.moves / (OWN_MOVES - 1));
    expect(results).toEqual([...Array(scoredGames).fill("scored"), "decided"]);
    expect(calls.every((c) => c.moves === MOVES.length && c.side === 1)).toBe(true);
    const row = await candidate();
    expect(row?.fp_state).toBe(FP_RESTRICTED);
    expect(row?.fp_lines).toBeNull();
    expect(row?.fp_judged_at).toBe(d.now);
    expect(JSON.parse(row!.fp_detail!)).toEqual([
      expect.objectContaining({ line: "away", rule: "avg", games: scoredGames, avg: 0 }),
    ]);
    // 採点したのは新しい方の局。離れた手には a が付く
    const { results: scored } = await env.RECORDS.prepare(
      "SELECT room_code, sc_v, sc_loss FROM fairplay_game WHERE sc_v IS NOT NULL ORDER BY room_code",
    ).all<{ room_code: string; sc_v: number; sc_loss: string }>();
    expect(scored.map((r) => r.room_code)).toEqual(["SC00", "SC01"].slice(0, scoredGames));
    expect(scored[0].sc_v).toBe(SCORER_VERSION);
    expect(scored[0].sc_loss.startsWith(",0a,0a")).toBe(true);
  });

  it("clears a candidate whose moves are far from the best", async () => {
    await seedCandidate("away");
    await seedGame("SC10", Date.now());
    await seedGame("SC11", Date.now() - 1000);
    const { d } = deps(400);
    expect(await runUntilSettled(d)).toEqual(["scored", "decided"]);
    expect((await candidate())?.fp_state).toBe(FP_CLEARED);
  });

  it("settles each line on its own and keeps the undecided ones", async () => {
    await seedCandidate("noaway,partial");
    // 毎手画面を離れた勝ち局。partial は離れなかった手が足りず「制限しない」に決まり、
    // noaway は勝ち局の手数が足りないので次の対局を待つ
    await seedGame("SC20", Date.now());
    const { d } = deps(10);
    expect(await runUntilSettled(d)).toEqual(["scored", "wait"]);
    const row = await candidate();
    expect(row?.fp_state).toBe(FP_CANDIDATE);
    expect(row?.fp_lines).toBe("noaway");
    expect(row?.fp_judged_at).toBeNull();
    expect(JSON.parse(row!.fp_detail!)).toEqual([expect.objectContaining({ line: "partial", rule: "clear", otherMoves: 0 })]);
    // 決まった線は、局が増えても判定し直さない
    expect(await processCandidate(d, UID)).toBe("wait");
    expect(JSON.parse((await candidate())!.fp_detail!)).toHaveLength(1);
  });

  it("gives up on a game after repeated failures, and on games whose record is gone", async () => {
    await seedCandidate("away");
    await seedGame("SC30", Date.now());
    await seedGame("SC31", Date.now() - 1000, { record: false });
    const { d, calls } = deps(0, {
      score: async () => {
        throw new Error("engine crashed");
      },
    });
    await expect(processCandidate(d, UID)).rejects.toThrow("engine crashed");
    await expect(processCandidate(d, UID)).rejects.toThrow("engine crashed");
    // 3回目はエンジンを呼ばずに、採点できた手が無い局として書く
    expect(await processCandidate(d, UID)).toBe("scored");
    // 次の局は記録が消えているので、同じく採点できた手が無い局として書く
    expect(await processCandidate(d, UID)).toBe("scored");
    expect(calls).toHaveLength(0);
    const { results } = await env.RECORDS.prepare("SELECT sc_v, sc_loss FROM fairplay_game ORDER BY room_code").all<{
      sc_v: number;
      sc_loss: string;
    }>();
    expect(results).toEqual([
      { sc_v: SCORER_VERSION, sc_loss: "" },
      { sc_v: SCORER_VERSION, sc_loss: "" },
    ]);
    expect(await processCandidate(d, UID)).toBe("wait");
  });

  it("ignores players who are no longer candidates", async () => {
    await seedCandidate("away");
    await env.DB.prepare("UPDATE player_rating SET fp_state = ?1 WHERE uid = ?2").bind(FP_CLEARED, UID).run();
    const { d } = deps(0);
    expect(await processCandidate(d, UID)).toBe("gone");
    expect(await processCandidate(d, "dddddddd-4444-4444-8444-444444444444")).toBe("gone");
  });
});
