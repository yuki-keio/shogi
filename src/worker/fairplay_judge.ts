// SPDX-License-Identifier: GPL-3.0-only

// ソフト指しの自動制限の2段目：候補の人の採点した局から「制限する」「制限しない」を決める。
// 採点そのもの（やねうら王）は src/fairplay/、局を選んで渡すのも src/fairplay/scorer.ts。ここは判定の計算だけ。
// 基準の数値は秘密の設定値 FAIRPLAY_CONFIG の judge に置く（fairplay.ts と同じ JSON）。

import { configNumber, type FairplayLine, type ReportRule } from "./fairplay";

export type JudgeConfig = {
  early: { moves: number; avg: number };
  away: { moves: number; avg: number };
  noaway: { moves: number; avg: number };
  /** 判定する時点の実力値（表示）がこれ以上なら、どの線も moves 手で平均 avg 点以下 */
  top: { rating: number; moves: number; avg: number };
  /** 損が loss 点以内の手（最善に近い手）の割合が share 以上なら制限（early・away・noaway と top に共通。同じ手数で判定） */
  near: { loss: number; share: number };
  partial: { awayMoves: number; awayAvg: number; otherMoves: number; gap: number; boot: number; maxGames: number };
};

function pick<K extends string>(obj: unknown, keys: readonly K[]): Record<K, number> {
  const out = {} as Record<K, number>;
  for (const key of keys) out[key] = configNumber(obj, key);
  return out;
}

let cachedRaw: string | undefined;
let cachedConfig: JudgeConfig | null = null;

/** FAIRPLAY_CONFIG の judge を読む。無い・読めないときは null（判定しない） */
export function parseJudgeConfig(raw: string | undefined): JudgeConfig | null {
  if (raw === cachedRaw) return cachedConfig;
  cachedRaw = raw;
  cachedConfig = null;
  if (!raw) return null;
  try {
    const judge = (JSON.parse(raw) as Record<string, unknown>).judge as Record<string, unknown> | undefined;
    cachedConfig = {
      early: pick(judge?.early, ["moves", "avg"]),
      away: pick(judge?.away, ["moves", "avg"]),
      noaway: pick(judge?.noaway, ["moves", "avg"]),
      top: pick(judge?.top, ["rating", "moves", "avg"]),
      near: pick(judge?.near, ["loss", "share"]),
      partial: pick(judge?.partial, ["awayMoves", "awayAvg", "otherMoves", "gap", "boot", "maxGames"]),
    };
  } catch (e) {
    console.warn(`[FAIRPLAY] judge config ignored: ${String(e)}`);
  }
  return cachedConfig;
}

// ---- 採点した手 ----------------------------------------------------------------

/** 採点した1手。away は画面を離れた手か（値が届かなかった手は null） */
export type ScoredMove = { loss: number; away: boolean | null };

/**
 * fairplay_game.sc_loss の形。13手目以降の本人の手ごとに1つ、カンマ区切り。
 * 採点から除いた手は空、採点した手は損の点数に、画面を離れた手なら "a"・値が届かなかった手なら "?" を付ける
 */
export function encodeScored(moves: ({ loss: number; away: boolean | null } | null)[]): string {
  return moves.map((m) => (m === null ? "" : `${m.loss}${m.away === true ? "a" : m.away === null ? "?" : ""}`)).join(",");
}

export function decodeScored(text: string | null | undefined): ScoredMove[] {
  if (!text) return [];
  const out: ScoredMove[] = [];
  for (const part of text.split(",")) {
    const m = /^(\d+)([a?]?)$/.exec(part);
    if (!m) continue;
    out.push({ loss: Number(m[1]), away: m[2] === "a" ? true : m[2] === "?" ? null : false });
  }
  return out;
}

// ---- 判定 ----------------------------------------------------------------------

/** 判定に使う1局。新しい方から並べて渡す。scored は採点済みなら採点した手、まだなら null */
export type JudgeGame = {
  roomCode: string;
  score2: number;
  moves: number;
  awayMoves: number;
  scored: ScoredMove[] | null;
};

export type JudgeDetail = {
  /** report = 通報された人の再審査 */
  line: FairplayLine | "report";
  /** avg / near / gap = 制限した基準。clear = 手数に届いて基準に当たらなかった。hopeless = 途中で届かないと決まった */
  rule: "avg" | "near" | "gap" | "clear" | "hopeless";
  rating: number;
  games: number;
  moves: number;
  avg: number | null;
  /** 最善に近い手（損が near.loss 点以内）の割合 */
  near: number | null;
  awayMoves?: number;
  awayAvg?: number | null;
  otherMoves?: number;
  otherAvg?: number | null;
  boot?: number;
};

export type LineDecision =
  | { kind: "restrict"; detail: JudgeDetail }
  | { kind: "clear"; detail: JudgeDetail }
  /** 次にこの局を採点してほしい */
  | { kind: "score"; roomCode: string }
  /** 採点できる局が足りない。次の対局を待つ */
  | { kind: "wait" };

/** 画面を離れた対局 = 数えた手の半分以上で画面を離れた局 */
function isAwayGame(g: JudgeGame): boolean {
  return g.moves > 0 && g.awayMoves * 2 >= g.moves;
}

/** 線ごとの採点する局（新しい方から） */
export function eligibleGames(config: JudgeConfig, line: FairplayLine, games: readonly JudgeGame[]): JudgeGame[] {
  switch (line) {
    case "away":
    case "early":
      return games.filter(isAwayGame);
    case "noaway":
      return games.filter((g) => g.score2 === 2);
    case "partial":
      return games.filter((g) => g.awayMoves > 0).slice(0, config.partial.maxGames);
  }
}

const round1 = (x: number) => Math.round(x * 10) / 10;
const round3 = (x: number) => Math.round(x * 1000) / 1000;

/**
 * 1つの線の判定。rating は判定する時点の実力値（表示）、games は新しい方から並べたその人の局。
 * 新しい方から局単位で足し、基準の手数に届いた局の手まで含めて平均する。
 * 採点していない局に当たったら、その局の採点を頼む（{kind:"score"}）
 */
export function judgeLine(
  config: JudgeConfig,
  line: FairplayLine,
  rating: number,
  games: readonly JudgeGame[],
): LineDecision {
  const eligible = eligibleGames(config, line, games);
  if (rating >= config.top.rating) return judgeAverage(config.near, line, rating, eligible, config.top);
  if (line === "partial") return judgePartial(config, rating, eligible);
  return judgeAverage(config.near, line, rating, eligible, config[line]);
}

/**
 * 通報された人の再審査。games は新しい方から並べた全局で、勝ち負けと画面離れでは選ばない。
 * 平均だけで決める（最善に近い手の割合は値として残すだけで、制限にも打ち切りにも使わない）
 */
export function judgeReport(
  config: JudgeConfig,
  rule: ReportRule,
  rating: number,
  games: readonly JudgeGame[],
): LineDecision {
  return judgeAverage({ loss: config.near.loss, share: Infinity }, "report", rating, games, rule);
}

function judgeAverage(
  nearRule: JudgeConfig["near"],
  line: JudgeDetail["line"],
  rating: number,
  eligible: readonly JudgeGame[],
  rule: { moves: number; avg: number },
): LineDecision {
  const { loss: nearLoss, share } = nearRule;
  let n = 0;
  let sum = 0;
  let near = 0;
  let used = 0;
  const detail = (kind: JudgeDetail["rule"]): JudgeDetail => ({
    line,
    rule: kind,
    rating,
    games: used,
    moves: n,
    avg: n > 0 ? round1(sum / n) : null,
    near: n > 0 ? round3(near / n) : null,
  });
  for (const g of eligible) {
    if (g.scored === null) return { kind: "score", roomCode: g.roomCode };
    for (const m of g.scored) {
      n += 1;
      sum += m.loss;
      if (m.loss <= nearLoss) near += 1;
    }
    used += 1;
    if (n >= rule.moves) {
      if (sum / n <= rule.avg) return { kind: "restrict", detail: detail("avg") };
      if (near / n >= share) return { kind: "restrict", detail: detail("near") };
      return { kind: "clear", detail: detail("clear") };
    }
    // 残りの手がすべて損0（最善に近い手）でも届かないなら、ここで終える（分母は基準の手数。見逃す側にだけずれる）
    if (sum / rule.moves > rule.avg && (near + rule.moves - n) / rule.moves < share) {
      return { kind: "clear", detail: detail("hopeless") };
    }
  }
  return { kind: "wait" };
}

type PartialGame = { an: number; asum: number; on: number; osum: number };

function judgePartial(config: JudgeConfig, rating: number, eligible: readonly JudgeGame[]): LineDecision {
  const rule = config.partial;
  const perGame: PartialGame[] = [];
  let an = 0;
  let asum = 0;
  let on = 0;
  let osum = 0;
  let n = 0;
  const detail = (kind: JudgeDetail["rule"], boot?: number): JudgeDetail => ({
    line: "partial",
    rule: kind,
    rating,
    games: perGame.length,
    moves: n,
    avg: null,
    near: null,
    awayMoves: an,
    awayAvg: an > 0 ? round1(asum / an) : null,
    otherMoves: on,
    otherAvg: on > 0 ? round1(osum / on) : null,
    ...(boot === undefined ? {} : { boot: round3(boot) }),
  });
  for (const g of eligible) {
    if (g.scored === null) return { kind: "score", roomCode: g.roomCode };
    const pg: PartialGame = { an: 0, asum: 0, on: 0, osum: 0 };
    for (const m of g.scored) {
      n += 1;
      if (m.away === true) {
        pg.an += 1;
        pg.asum += m.loss;
      } else if (m.away === false) {
        pg.on += 1;
        pg.osum += m.loss;
      }
    }
    perGame.push(pg);
    an += pg.an;
    asum += pg.asum;
    on += pg.on;
    osum += pg.osum;
    if (an >= rule.awayMoves) {
      const awayAvg = asum / an;
      if (awayAvg > rule.awayAvg || on < rule.otherMoves || osum / on - awayAvg < rule.gap) {
        return { kind: "clear", detail: detail("clear") };
      }
      const boot = bootstrapPositive(perGame);
      return boot >= rule.boot ? { kind: "restrict", detail: detail("gap", boot) } : { kind: "clear", detail: detail("clear", boot) };
    }
    // 残りの離れた手がすべて損0でも、離れた手の平均が基準に届かない
    if (asum / rule.awayMoves > rule.awayAvg) return { kind: "clear", detail: detail("hopeless") };
  }
  return { kind: "wait" };
}

/** 局単位の選び直しの回数。乱数の種は固定（同じ局なら毎回同じ結果） */
const BOOTSTRAP_ROUNDS = 2000;
const BOOTSTRAP_SEED = 1;

/** 決まった種から同じ並びを出す乱数（mulberry32） */
function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 局を選び直したとき、「離れなかった手の平均 − 離れた手の平均」が正になった割合 */
export function bootstrapPositive(perGame: readonly PartialGame[]): number {
  const m = perGame.length;
  if (m === 0) return 0;
  const random = seededRandom(BOOTSTRAP_SEED);
  let positive = 0;
  for (let round = 0; round < BOOTSTRAP_ROUNDS; round++) {
    let an = 0;
    let asum = 0;
    let on = 0;
    let osum = 0;
    for (let i = 0; i < m; i++) {
      const g = perGame[Math.floor(random() * m)];
      an += g.an;
      asum += g.asum;
      on += g.on;
      osum += g.osum;
    }
    if (an > 0 && on > 0 && osum / on - asum / an > 0) positive += 1;
  }
  return positive / BOOTSTRAP_ROUNDS;
}
