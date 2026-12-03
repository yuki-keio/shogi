// SPDX-License-Identifier: GPL-3.0-only

// 採点の Worker の中身：候補の人を1人見て、判定できれば判定し、できなければ次に採点する局を1局だけ採点する。
// 判定の計算は fairplay_judge.ts、1局の採点は score.ts。ここは D1 との読み書きと、その間のつなぎ。
// 🔴 uid は Cloudflare の外に出さない（ログにも出さない）。

import { FP_CANDIDATE, FP_CLEARED, FP_RESTRICTED, parseLines, parsePlyList, type FairplayLine } from "../worker/fairplay";
import {
  decodeScored,
  encodeScored,
  judgeLine,
  type JudgeConfig,
  type JudgeDetail,
  type JudgeGame,
} from "../worker/fairplay_judge";
import { RECORD_KEEP_MS } from "../worker/game_record";
import { displayRating } from "../worker/rating";
import { FIRST_SCORED_PLY, SCORER_VERSION } from "./score";

/** 1局の本人の手を採点する（score.ts の scoreGame をエンジンにつないだもの） */
export type ScoreFn = (moves: string[], side: 0 | 1) => Promise<(number | null)[]>;

export type ScorerDeps = {
  db: D1Database;
  records: D1Database;
  config: JudgeConfig;
  now: number;
  score: ScoreFn;
  /** 局ごとの採点の試みの回数を1つ増やして保存し、増やす前の回数を返す。終わったら clear で消す */
  attempts: { bump(key: string): Promise<number>; clear(key: string): void };
};

/**
 * scored = 1局採点した（続きがある）/ decided = 判定した / wait = 局が足りないので次の対局を待つ /
 * gone = 候補ではなくなっていた
 */
export type ProcessResult = "scored" | "decided" | "wait" | "gone";

/** 同じ局で続けて失敗したら、採点できない局として飛ばす（その局でエンジンが落ち続けると先へ進めないため） */
const MAX_ATTEMPTS = 2;

type CandidateRow = { rating: number; fp_state: number; fp_lines: string | null; fp_detail: string | null };
type GameRow = {
  room_code: string;
  side: number;
  score2: number;
  moves: number;
  away_moves: number;
  sc_v: number | null;
  sc_loss: string | null;
};

export async function processCandidate(deps: ScorerDeps, uid: string): Promise<ProcessResult> {
  const row = await deps.db
    .prepare("SELECT rating, fp_state, fp_lines, fp_detail FROM player_rating WHERE uid = ?1")
    .bind(uid)
    .first<CandidateRow>();
  if (!row || row.fp_state !== FP_CANDIDATE) return "gone";
  const lines = parseLines(row.fp_lines);
  const rating = displayRating(row.rating);
  const { results } = await deps.records
    .prepare(
      `SELECT room_code, side, score2, moves, away_moves, sc_v, sc_loss FROM fairplay_game
        WHERE uid = ?1 AND ended_at >= ?2 ORDER BY ended_at DESC, room_code DESC`,
    )
    .bind(uid, deps.now - RECORD_KEEP_MS)
    .all<GameRow>();
  const rows = results ?? [];
  const games: JudgeGame[] = rows.map((r) => ({
    roomCode: r.room_code,
    score2: r.score2,
    moves: r.moves,
    awayMoves: r.away_moves,
    scored: r.sc_v === SCORER_VERSION && r.sc_loss !== null ? decodeScored(r.sc_loss) : null,
  }));

  const details: JudgeDetail[] = [];
  const cleared: FairplayLine[] = [];
  let toScore: string | null = null;
  for (const line of lines) {
    const decision = judgeLine(deps.config, line, rating, games);
    if (decision.kind === "restrict") {
      await writeDecision(deps, uid, row, FP_RESTRICTED, [], [...details, decision.detail]);
      console.log(`[FAIRPLAY] restricted: ${line} ${decision.detail.rule}`);
      return "decided";
    }
    if (decision.kind === "clear") {
      details.push(decision.detail);
      cleared.push(line);
    } else if (decision.kind === "score" && toScore === null) {
      toScore = decision.roomCode;
    }
  }
  // 決まった線は外して残す（あとで別の局が足されても、決まった線を判定し直さない）
  const remaining = lines.filter((line) => !cleared.includes(line));
  if (cleared.length > 0 || remaining.length === 0) {
    await writeDecision(deps, uid, row, remaining.length === 0 ? FP_CLEARED : FP_CANDIDATE, remaining, details);
    if (remaining.length === 0) {
      console.log(`[FAIRPLAY] cleared: ${cleared.join(",")}`);
      return "decided";
    }
  }
  const target = toScore === null ? undefined : rows.find((r) => r.room_code === toScore);
  if (!target) return "wait";
  await scoreOne(deps, uid, target);
  return "scored";
}

/** 判定を書く。候補のままのときだけ書く（並行して別の判定が入っていたら何もしない） */
async function writeDecision(
  deps: ScorerDeps,
  uid: string,
  row: CandidateRow,
  state: number,
  remaining: FairplayLine[],
  details: JudgeDetail[],
): Promise<void> {
  let past: unknown[] = [];
  try {
    const parsed = row.fp_detail ? JSON.parse(row.fp_detail) : [];
    if (Array.isArray(parsed)) past = parsed;
  } catch {
    // 壊れていたら新しい分だけ残す
  }
  const final = state !== FP_CANDIDATE;
  await deps.db
    .prepare(
      `UPDATE player_rating SET fp_state = ?1, fp_lines = ?2, fp_detail = ?3,
         fp_judged_at = CASE WHEN ?4 THEN ?5 ELSE fp_judged_at END
       WHERE uid = ?6 AND fp_state = ?7`,
    )
    .bind(
      state,
      remaining.length > 0 ? remaining.join(",") : null,
      JSON.stringify([...past, ...details]),
      final ? 1 : 0,
      deps.now,
      uid,
      FP_CANDIDATE,
    )
    .run();
}

type RecordRow = { moves: string; ply_away: string | null };

/** 1局を採点して fairplay_game に書く。記録が消えていた・続けて失敗した局は、採点できた手が無い局として書く */
async function scoreOne(deps: ScorerDeps, uid: string, game: GameRow): Promise<void> {
  const key = `${uid}|${game.room_code}`;
  let encoded = "";
  if ((await deps.attempts.bump(key)) < MAX_ATTEMPTS) {
    const record = await deps.records
      .prepare("SELECT moves, ply_away FROM online_game_record WHERE room_code = ?1")
      .bind(game.room_code)
      .first<RecordRow>();
    if (record) {
      const side: 0 | 1 = game.side === 1 ? 1 : 0;
      const losses = await deps.score(record.moves.split(" ").filter(Boolean), side);
      const away = parsePlyList(record.ply_away);
      encoded = encodeScored(
        losses.map((loss, j) => {
          if (loss === null) return null;
          const count = away[FIRST_SCORED_PLY + side + 2 * j];
          return { loss, away: count === null || count === undefined ? null : count > 0 };
        }),
      );
    }
  }
  await deps.records
    .prepare("UPDATE fairplay_game SET sc_v = ?1, sc_loss = ?2 WHERE uid = ?3 AND room_code = ?4")
    .bind(SCORER_VERSION, encoded, uid, game.room_code)
    .run();
  deps.attempts.clear(key);
}
