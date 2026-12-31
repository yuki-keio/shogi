// SPDX-License-Identifier: GPL-3.0-only

// 実力値の読み書き（D1）。計算そのものは rating.ts、対局への当て込みは
// match_room.ts / bot_result.ts。ここは「保存の都合」だけを引き受ける。
//
// 二重適用の防止は rated_game の主キーに任せている。実力値更新は必ず
//   batch([INSERT rated_game, UPSERT player_rating ...])
// の1トランザクションで撃つので、同じ game_key で2回目を撃つと
// バッチごと失敗して1点も動かない（D1 の batch は SQL トランザクション）。
// これで DO alarm の再実行も、COM戦の引換券の再送も、同じ1つの仕組みで弾ける。

import {
  applyGame,
  botPairKey,
  BOT_SCALE,
  displayRating,
  INTERNAL_START,
  jstDateKey,
  pairKey,
  quickResignKey,
  quickResignScale,
  ratingView,
  START_RANK,
  streakScale,
  weekNo,
  type RatingOutcome,
  type RatingView,
  type Score,
} from "./rating";

export type PlayerRating = {
  uid: string;
  rating: number;
  bestRank: number;
  /** 勝ち＋負け＋引き分け（COM戦を含む）。0 なら新しい番号（fairplay.ts の早めの線） */
  games: number;
  /** ソフト指しの自動制限の状態（fairplay.ts の FP_*）と判定した時刻 */
  fpState: number;
  fpJudgedAt: number | null;
  /** 通報を受けた再審査の途中か（report.ts） */
  reviewing: boolean;
};

type Row = {
  uid: string;
  rating: number;
  best_rank: number;
  games: number;
  fp_state: number;
  fp_judged_at: number | null;
  rp_at: number | null;
};

/** まだ1局も指していない人の初期値。行は作らない（読むだけで書き込まない） */
function freshPlayer(uid: string): PlayerRating {
  return { uid, rating: INTERNAL_START, bestRank: START_RANK, games: 0, fpState: 0, fpJudgedAt: null, reviewing: false };
}

export async function loadPlayers(
  db: D1Database,
  uids: string[],
): Promise<Map<string, PlayerRating>> {
  const wanted = [...new Set(uids.filter((uid) => typeof uid === "string" && uid.length > 0))];
  const found = new Map<string, PlayerRating>(wanted.map((uid) => [uid, freshPlayer(uid)]));
  if (wanted.length === 0) return found;
  const placeholders = wanted.map((_, i) => `?${i + 1}`).join(", ");
  const { results } = await db
    .prepare(
      `SELECT uid, rating, best_rank, wins + losses + draws AS games, fp_state, fp_judged_at, rp_at
         FROM player_rating WHERE uid IN (${placeholders})`,
    )
    .bind(...wanted)
    .all<Row>();
  for (const row of results ?? []) {
    found.set(row.uid, {
      uid: row.uid,
      rating: row.rating,
      bestRank: row.best_rank,
      games: row.games,
      fpState: row.fp_state,
      fpJudgedAt: row.fp_judged_at,
      reviewing: row.rp_at !== null,
    });
  }
  return found;
}

export async function loadPlayer(db: D1Database, uid: string): Promise<PlayerRating> {
  return (await loadPlayers(db, [uid])).get(uid) ?? freshPlayer(uid);
}

/** ロビー用。行が無い人にも 5級/1500 を返す（行は作らない） */
export async function loadView(db: D1Database, uid: string): Promise<RatingView> {
  const player = await loadPlayer(db, uid);
  return ratingView(player.rating, player.bestRank);
}

/** その日に key で記録した行の数（同じ相手との対局・COM戦・すぐ投了のどれも、これで数える） */
async function countPairGames(db: D1Database, key: string, day: string): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM rated_game WHERE pair_key = ?1 AND played_on = ?2")
    .bind(key, day)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** 同じ相手とその日に何局目になるか（これから指す1局を含む） */
export async function pairGameNumber(
  db: D1Database,
  uidA: string,
  uidB: string,
  nowMs: number,
): Promise<number> {
  return (await countPairGames(db, pairKey(uidA, uidB), jstDateKey(nowMs))) + 1;
}

export async function botGamesToday(db: D1Database, uid: string, nowMs: number): Promise<number> {
  return countPairGames(db, botPairKey(uid), jstDateKey(nowMs));
}

/**
 * 週の列を今週（?1）に進める。今週の1局目なら、前の週の合計を pw_beaten へ移し、対局前の実力値を週の始まりにする。
 * 値はすべて更新前の行から計算される（SQLite の UPDATE）ので、式の順番に意味はない
 */
const rollWeek = (games: 0 | 1, beaten: "?10" | "0") => `
         wk = ?1,
         wk_rating = CASE wk WHEN ?1 THEN wk_rating ELSE rating END,
         wk_games = CASE wk WHEN ?1 THEN wk_games ELSE 0 END + ${games},
         wk_prev_at = CASE wk WHEN ?1 THEN wk_prev_at ELSE updated_at END,
         wk_beaten = CASE wk WHEN ?1 THEN wk_beaten ELSE 0 END + ${beaten},
         pw_beaten = CASE wk WHEN ?1 THEN pw_beaten WHEN ?1 - 1 THEN wk_beaten ELSE 0 END`;

function upsert(
  db: D1Database,
  before: PlayerRating,
  outcome: RatingOutcome,
  score: Score,
  nowMs: number,
  /** 勝った相手の実力値に連戦の倍率を掛けた値。勝っていない対局とCOM戦は 0 */
  beaten: number,
) {
  // 戦績は加算、実力値と到達最高段級位は算出済みの絶対値で置く。
  // 同じ人が同時に2局を終えることはない（1人は1部屋にしか入れない）ので、
  // 読んでから書くまでの間に別の対局が割り込む筋は実質ない。
  return db
    .prepare(
      `INSERT INTO player_rating
         (uid, rating, best_rank, wins, losses, draws, updated_at, wk, wk_rating, wk_games, wk_prev_at, wk_beaten)
         VALUES (?2, ?3, ?4, ?5, ?6, ?7, ?8, ?1, ?9, 1, 0, ?10)
       ON CONFLICT(uid) DO UPDATE SET ${rollWeek(1, "?10")},
         rating = ?3, best_rank = ?4,
         wins = wins + ?5, losses = losses + ?6, draws = draws + ?7,
         updated_at = ?8`,
    )
    .bind(
      weekNo(nowMs),
      before.uid,
      outcome.rating,
      outcome.bestRank,
      score === 1 ? 1 : 0,
      score === 0 ? 1 : 0,
      score === 0.5 ? 1 : 0,
      nowMs,
      before.rating,
      beaten,
    );
}

/** 実力値が動かないCOM戦（初段以上）。30日以内に対局した人として数えるための時刻と、週だけを進める */
export async function touchPlayer(db: D1Database, uid: string, nowMs: number): Promise<void> {
  await db
    .prepare(`UPDATE player_rating SET ${rollWeek(0, "0")}, updated_at = ?3 WHERE uid = ?2`)
    .bind(weekNo(nowMs), uid, nowMs)
    .run();
}

/**
 * ランキングに出す名前と表示設定。name を省くと名前は変えない（null は匿名）。
 * 行は作らない。初めての人の分は、1局指した後にもう一度相手を探したときに入る
 */
export async function saveRankProfile(
  db: D1Database,
  uid: string,
  { hidden, name }: { hidden: boolean; name?: string | null },
): Promise<void> {
  await db
    .prepare(
      `UPDATE player_rating SET rank_hidden = ?2, name = CASE WHEN ?3 THEN ?4 ELSE name END
        WHERE uid = ?1 AND (rank_hidden <> ?2 OR (?3 AND name IS NOT ?4))`,
    )
    .bind(uid, hidden ? 1 : 0, name === undefined ? 0 : 1, name ?? null)
    .run();
}

function insertGame(db: D1Database, gameKey: string, key: string, day: string, nowMs: number) {
  return db
    .prepare(
      "INSERT INTO rated_game (game_key, played_on, pair_key, created_at) VALUES (?1, ?2, ?3, ?4)",
    )
    .bind(gameKey, day, key, nowMs);
}

/** 判定に要るのは当日ぶんだけ。ごくたまに古い行を落として表を小さく保つ */
const PRUNE_PROBABILITY = 0.02;
const PRUNE_KEEP_DAYS = 3;

function pruneStatement(db: D1Database, nowMs: number) {
  const cutoff = jstDateKey(nowMs - PRUNE_KEEP_DAYS * 24 * 3600 * 1000);
  return db.prepare("DELETE FROM rated_game WHERE played_on < ?1").bind(cutoff);
}

function withPrune(db: D1Database, statements: D1PreparedStatement[], nowMs: number) {
  if (Math.random() >= PRUNE_PROBABILITY) return statements;
  // 掃除はバッチの末尾に足す。先頭に置くと、二重適用で巻き戻すたびに掃除も巻き戻る
  return [...statements, pruneStatement(db, nowMs)];
}

/** 対局の前の値のうち、対局記録（ソフト指しの自動制限）が使うもの */
export type PlayerBefore = { games: number; fpState: number; reviewing?: boolean };

export type MatchRatingResult = {
  sente: RatingOutcome;
  gote: RatingOutcome;
  before: { sente: PlayerBefore; gote: PlayerBefore };
};

/**
 * 対人戦（だれかと対戦）1局ぶんの反映。
 * 既に同じ room_code で反映済みなら null を返す（二重適用なし）。
 */
export async function applyMatchRating(
  db: D1Database,
  params: {
    roomCode: string;
    senteUid: string;
    goteUid: string;
    /** 先手から見た結果 */
    senteScore: Score;
    /** 負けた側のすぐ投了で終わったか（QUICK_RESIGN_MAX_MOVES） */
    quickResign?: boolean;
    nowMs: number;
  },
): Promise<MatchRatingResult | null> {
  const { roomCode, senteUid, goteUid, senteScore, quickResign = false, nowMs } = params;
  if (!senteUid || !goteUid || senteUid === goteUid) return null;

  const day = jstDateKey(nowMs);
  const key = pairKey(senteUid, goteUid);
  const resignKey = quickResign ? quickResignKey(senteScore === 0 ? senteUid : goteUid) : null;
  const [players, priorGames, priorResigns] = await Promise.all([
    loadPlayers(db, [senteUid, goteUid]),
    countPairGames(db, key, day),
    resignKey ? countPairGames(db, resignKey, day) : 0,
  ]);
  const sente = players.get(senteUid)!;
  const gote = players.get(goteUid)!;
  const scale = streakScale(priorGames + 1);
  const loserScales = resignKey ? [scale, quickResignScale(priorResigns + 1)] : [scale];
  const goteScore = (1 - senteScore) as Score;
  // 週間のポイントは減ることがないので、連戦で最小値（±1）になる5局目からは足さない。足すと、負けてもらい続けるだけで増える
  const beaten = (score: Score, opponent: PlayerRating) =>
    score === 1 && scale !== "min" ? Math.round(displayRating(opponent.rating) * scale) : 0;

  const senteOut = applyGame({
    rating: sente.rating,
    bestRank: sente.bestRank,
    opponentRating: gote.rating,
    score: senteScore,
    scales: senteScore === 0 ? loserScales : [scale],
  });
  const goteOut = applyGame({
    rating: gote.rating,
    bestRank: gote.bestRank,
    opponentRating: sente.rating,
    score: goteScore,
    scales: goteScore === 0 ? loserScales : [scale],
  });

  await db.batch(
    withPrune(
      db,
      [
        insertGame(db, roomCode, key, day, nowMs),
        // すぐ投了は、対局の行とは別に投了した人の行も足して数える
        ...(resignKey ? [insertGame(db, `${roomCode}|RESIGN`, resignKey, day, nowMs)] : []),
        upsert(db, sente, senteOut, senteScore, nowMs, beaten(senteScore, gote)),
        upsert(db, gote, goteOut, goteScore, nowMs, beaten(goteScore, sente)),
      ],
      nowMs,
    ),
  );
  return {
    sente: senteOut,
    gote: goteOut,
    before: {
      sente: { games: sente.games, fpState: sente.fpState, reviewing: sente.reviewing },
      gote: { games: gote.games, fpState: gote.fpState, reviewing: gote.reviewing },
    },
  };
}

/**
 * COM戦1局ぶんの反映。呼ぶ前に「1級以下か」「棋譜が本物か」を確かめておくこと。
 * 券（jti）を game_key に使うので、同じ券で2回目を撃つとバッチごと失敗する。
 */
export async function applyBotRating(
  db: D1Database,
  params: {
    ticketId: string;
    uid: string;
    score: Score;
    comRating: number;
    nowMs: number;
  },
): Promise<RatingOutcome | null> {
  const { ticketId, uid, score, comRating, nowMs } = params;
  const day = jstDateKey(nowMs);
  const key = botPairKey(uid);
  const player = await loadPlayer(db, uid);
  const outcome = applyGame({
    rating: player.rating,
    bestRank: player.bestRank,
    // 引き分けは棋譜で確かめず自己申告のまま受けるが、applyGame が引き分けを動かさないので増える道は無い。
    // 🔴 引き分けを動かすように戻すなら、格上のCOMとの引き分けで増えないようここで塞ぎ直すこと
    opponentRating: comRating,
    score,
    scales: [BOT_SCALE],
  });
  await db.batch(
    withPrune(db, [insertGame(db, ticketId, key, day, nowMs), upsert(db, player, outcome, score, nowMs, 0)], nowMs),
  );
  return outcome;
}
