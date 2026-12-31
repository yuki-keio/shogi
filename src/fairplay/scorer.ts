// SPDX-License-Identifier: GPL-3.0-only

// 採点の Worker の中身：候補の人か、通報を受けて調査中の人（player_rating.rp_at）を1人見て、判定できれば判定し、
// できなければ次に採点する局を1局だけ採点する。
// 判定の計算は fairplay_judge.ts、1局の採点は score.ts。ここは D1 との読み書きと、その間のつなぎ。
// 🔴 uid は Cloudflare の外に出さない（ログにも出さない）。

import {
  FP_CANDIDATE,
  FP_CLEARED,
  FP_RESTRICTED,
  parseLines,
  parsePlyList,
  type FairplayLine,
  type ReportRule,
} from "../worker/fairplay";
import {
  decodeScored,
  encodeScored,
  judgeLine,
  judgeReport,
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
  /** 通報された人の再審査の基準。null なら再審査を進めない（調査中のまま残す） */
  report: ReportRule | null;
  now: number;
  score: ScoreFn;
  /** 局ごとの採点の試みの回数を1つ増やして保存し、増やす前の回数を返す。終わったら clear で消す */
  attempts: { bump(key: string): Promise<number>; clear(key: string): void };
};

/**
 * scored = 1局採点した（続きがある）/ decided = 判定した / wait = 局が足りないので次の対局を待つ /
 * gone = 候補でも調査中でもなくなっていた / changed = 見ている間に状態が変わったので、もう一度見る
 */
export type ProcessResult = "scored" | "decided" | "wait" | "gone" | "changed";

/** 同じ局で続けて失敗したら、採点できない局として飛ばす（その局でエンジンが落ち続けると先へ進めないため） */
const MAX_ATTEMPTS = 2;

type PlayerRow = {
  rating: number;
  games: number;
  fp_state: number;
  fp_lines: string | null;
  fp_judged_at: number | null;
  fp_detail: string | null;
  rp_at: number | null;
  rp_games: number | null;
};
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
    .prepare(
      `SELECT rating, wins + losses + draws AS games, fp_state, fp_lines, fp_judged_at, fp_detail, rp_at, rp_games
         FROM player_rating WHERE uid = ?1`,
    )
    .bind(uid)
    .first<PlayerRow>();
  if (!row) return "gone";
  if (row.fp_state === FP_RESTRICTED) {
    // 調査中に、手作業などで制限された
    if (row.rp_at !== null) await save(deps, uid, row, { ...row, rp_at: null });
    return "gone";
  }
  const candidate = row.fp_state === FP_CANDIDATE;
  const rule = row.rp_at === null ? null : deps.report;
  if (!candidate && !rule) return "gone";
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

  const next = { ...row };
  const details: Detail[] = [];
  let toScore: string | null = null;

  if (candidate) {
    const lines = parseLines(row.fp_lines);
    const cleared: FairplayLine[] = [];
    for (const line of lines) {
      const decision = judgeLine(deps.config, line, rating, games);
      if (decision.kind === "restrict") {
        const restricted = { ...row, fp_state: FP_RESTRICTED, fp_lines: null, fp_judged_at: deps.now, rp_at: null };
        if (!(await save(deps, uid, row, restricted, [...details, decision.detail]))) return "changed";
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
    next.fp_lines = remaining.join(",") || null;
    if (remaining.length === 0) {
      next.fp_state = FP_CLEARED;
      next.fp_judged_at = deps.now;
    }
  }

  // 自動の判定で採点する局が残っている間は、そちらを先に進める。次の対局を待っているだけなら、待たずに再審査を進める
  if (rule && toScore === null) {
    const decision = judgeReport(deps.config, rule, rating, games);
    if (decision.kind === "score") {
      toScore = decision.roomCode;
    } else if (decision.kind !== "wait") {
      next.rp_at = null;
      next.rp_games = row.games;
      if (decision.kind === "clear") {
        details.push(decision.detail);
      } else {
        details.push({ ...decision.detail, prevState: next.fp_state, prevJudgedAt: next.fp_judged_at });
        next.fp_state = FP_RESTRICTED;
        next.fp_judged_at = deps.now;
      }
    }
  }

  if (details.length > 0 || next.fp_state !== row.fp_state) {
    if (!(await save(deps, uid, row, next, details))) return "changed";
    console.log(`[FAIRPLAY] judged: ${details.map((d) => `${d.line} ${d.rule}`).join(", ")}`);
  }
  const target = toScore === null ? undefined : rows.find((r) => r.room_code === toScore);
  if (target) {
    await scoreOne(deps, uid, target);
    return "scored";
  }
  return next.fp_state === FP_CANDIDATE || next.rp_at !== null ? "wait" : "decided";
}

/** 通報の再審査で制限したときは、制限する前の状態も残す */
type Detail = JudgeDetail & { prevState?: number; prevJudgedAt?: number | null };

/** 判定を書く。読んでから状態が変わっていたら（手作業の制限・新しい通報など）何も書かずに false を返す */
async function save(
  deps: ScorerDeps,
  uid: string,
  before: PlayerRow,
  after: PlayerRow,
  details: Detail[] = [],
): Promise<boolean> {
  let past: unknown[] = [];
  try {
    const parsed = before.fp_detail ? JSON.parse(before.fp_detail) : [];
    if (Array.isArray(parsed)) past = parsed;
  } catch {
    // 壊れていたら新しい分だけ残す
  }
  const result = await deps.db
    .prepare(
      `UPDATE player_rating
          SET fp_state = ?1, fp_lines = ?2, fp_judged_at = ?3, fp_detail = ?4, rp_at = ?5, rp_games = ?6
        WHERE uid = ?7 AND fp_state = ?8 AND rp_at IS ?9`,
    )
    .bind(
      after.fp_state,
      after.fp_lines,
      after.fp_judged_at,
      details.length > 0 ? JSON.stringify([...past, ...details]) : before.fp_detail,
      after.rp_at,
      after.rp_games,
      uid,
      before.fp_state,
      before.rp_at,
    )
    .run();
  return result.meta.changes > 0;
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
