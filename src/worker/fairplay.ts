// SPDX-License-Identifier: GPL-3.0-only

// ソフト指しの自動制限（だれかと対戦）。
//   1段目: 終局ごとに1局×1人の値（gameMetrics）を記録用 D1 の fairplay_game に足し、累計と直近の局から
//          採点する相手を選ぶ（detectLines）。当たった人は player_rating を「候補」にする（match_room.ts）
//   2段目: 候補の人の局をやねうら王で採点し、制限するかを決める（fairplay_judge.ts と src/fairplay/）
//   並ぶとき: 制限中の人は誰とも組まない（isRestricted。matchmaker.ts）
// 線と基準の数値は秘密の設定値 FAIRPLAY_CONFIG（JSON）に置き、コードには持たない。
// 設定が無い・読めないときは、候補にも制限にもしない。
// 🔴 uid は Cloudflare の外に出さない（ログにも出さない）。

export const FP_NONE = 0;
export const FP_CANDIDATE = 1;
export const FP_CLEARED = 2;
export const FP_RESTRICTED = 3;

export type FairplayLine = "away" | "noaway" | "partial" | "early";
const LINES: readonly FairplayLine[] = ["away", "noaway", "partial", "early"];

/** 1段目の線と、全員の制限を外す時刻。採点の基準（judge）は fairplay_judge.ts が同じ JSON から読む */
export type FairplayLineConfig = {
  /** 累計で判定し始める局数 */
  minGames: number;
  /** 直近の何局で判定するか（その局数がたまってから） */
  recentGames: number;
  away: { minMoves: number; awayRate: number; awayTimeRate: number; winRate: number };
  noaway: { minMoves: number; winRate: number; awayRateBelow: number; spreadMax: number };
  partial: { awayRateMin: number; awayRateBelow: number; winRate: number };
  early: { games: number; minMoves: number; awayRate: number; awayTimeRate: number; wins: number; spreadMax: number };
  /** これより前（epoch ms）に判定した制限は効かせない。全員の制限を一度に外すときに使う */
  releaseBefore: number;
};

/** 設定の値を取り出す。数でない・欠けているときは例外（設定ごと無効にする） */
export function configNumber(obj: unknown, key: string): number {
  const value = (obj as Record<string, unknown> | null | undefined)?.[key];
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`FAIRPLAY_CONFIG: ${key}`);
  return value;
}

function pick<K extends string>(obj: unknown, keys: readonly K[]): Record<K, number> {
  const out = {} as Record<K, number>;
  for (const key of keys) out[key] = configNumber(obj, key);
  return out;
}

let cachedRaw: string | undefined;
let cachedConfig: FairplayLineConfig | null = null;

/** FAIRPLAY_CONFIG を読む。同じ文字列なら前回の結果を使う（Worker の起動中は変わらない） */
export function parseLineConfig(raw: string | undefined): FairplayLineConfig | null {
  if (raw === cachedRaw) return cachedConfig;
  cachedRaw = raw;
  cachedConfig = null;
  if (!raw) return null;
  try {
    const json = JSON.parse(raw) as Record<string, unknown>;
    cachedConfig = {
      minGames: configNumber(json, "minGames"),
      recentGames: configNumber(json, "recentGames"),
      away: pick(json.away, ["minMoves", "awayRate", "awayTimeRate", "winRate"]),
      noaway: pick(json.noaway, ["minMoves", "winRate", "awayRateBelow", "spreadMax"]),
      partial: pick(json.partial, ["awayRateMin", "awayRateBelow", "winRate"]),
      early: pick(json.early, ["games", "minMoves", "awayRate", "awayTimeRate", "wins", "spreadMax"]),
      releaseBefore: typeof json.releaseBefore === "number" ? json.releaseBefore : 0,
    };
  } catch (e) {
    console.warn(`[FAIRPLAY] config ignored: ${String(e)}`);
  }
  return cachedConfig;
}

/** 通報された人の再審査の基準。直近の moves 手の平均が avg 点以下なら制限し、次の再審査は gap 局たってから受け付ける */
export type ReportRule = { moves: number; avg: number; gap: number };

/**
 * FAIRPLAY_CONFIG の judge.report を読む。無い・値が欠けているときは null（通報を記録するだけで、再審査はしない）。
 * 自動の判定の設定と別に読むのは、ここが欠けても自動の判定と今の制限を止めないため
 */
export function parseReportRule(raw: string | undefined): ReportRule | null {
  try {
    return pick((JSON.parse(raw ?? "") as { judge?: { report?: unknown } }).judge?.report, ["moves", "avg", "gap"]);
  } catch {
    return null;
  }
}

/** 並ぶときの判定。設定が無ければ制限しない。releaseBefore より前に判定した制限も効かせない */
export function isRestricted(
  config: FairplayLineConfig | null,
  state: number | null | undefined,
  judgedAt: number | null | undefined,
): boolean {
  return config !== null && state === FP_RESTRICTED && (judgedAt ?? 0) >= config.releaseBefore;
}

// ---- 1局×1人の値 ------------------------------------------------------------

export type GameMetrics = {
  /** 数えた手 = 本人の手から、対局の1手目（先手の初手）と画面側の値が届かなかった手（"-"）を除いたもの */
  moves: number;
  /** 数えた手のうち、画面を離れた回数が1以上の手 */
  awayMoves: number;
  /** 数えた手の考えた時間・画面を離れた時間の合計（ms） */
  thinkMs: number;
  awayMs: number;
  /** 数えた手の考えた時間（100ms未満は100ms）の自然対数の和と二乗和（ばらつきの計算用） */
  lnSum: number;
  lnSq: number;
};

/** カンマ区切りの1手ごとの列。"-"（届かなかった）や読めない値は null */
export function parsePlyList(list: string | null | undefined): (number | null)[] {
  if (!list) return [];
  return list.split(",").map((part) => {
    if (part === "" || part === "-") return null;
    const value = Number(part);
    return Number.isFinite(value) ? value : null;
  });
}

const MIN_THINK_MS_FOR_LOG = 100;

/** side: 0 = 先手（0, 2, 4… 手目）、1 = 後手（1, 3, 5… 手目） */
export function gameMetrics(
  plyMs: string | null,
  plyAway: string | null,
  plyAwayMs: string | null,
  side: 0 | 1,
): GameMetrics {
  const ms = parsePlyList(plyMs);
  const away = parsePlyList(plyAway);
  const awayMs = parsePlyList(plyAwayMs);
  const out: GameMetrics = { moves: 0, awayMoves: 0, thinkMs: 0, awayMs: 0, lnSum: 0, lnSq: 0 };
  for (let i = side; i < ms.length; i += 2) {
    if (i === 0) continue;
    const t = ms[i];
    const a = away[i];
    const am = awayMs[i];
    if (t === null || a === null || a === undefined || am === null || am === undefined) continue;
    out.moves += 1;
    if (a > 0) out.awayMoves += 1;
    out.thinkMs += t;
    out.awayMs += am;
    const ln = Math.log(Math.max(t, MIN_THINK_MS_FOR_LOG));
    out.lnSum += ln;
    out.lnSq += ln * ln;
  }
  return out;
}

// ---- 1段目：採点する相手を選ぶ線 ----------------------------------------------

/** fairplay_game を範囲ごとに足し合わせた値（列名は game_record.ts の SQL と同じ） */
export type WindowSums = {
  /** 局数 */
  k: number;
  /** 勝ち2・引き分け1・負け0 の合計 */
  s2: number;
  n: number;
  a: number;
  tm: number;
  am: number;
  sl: number;
  sl2: number;
  /** 新しい番号の最初の局の数（0 か 1） */
  fresh: number;
};

export type WindowStats = {
  games: number;
  moves: number;
  awayRate: number;
  awayTimeRate: number;
  winRate: number;
  wins: number;
  spread: number;
};

/** 範囲の率。数えた手が無い・考えた時間の合計が0の範囲は判定しない（null） */
export function windowStats(w: WindowSums): WindowStats | null {
  if (w.k <= 0 || w.n < 1 || w.tm <= 0) return null;
  const mean = w.sl / w.n;
  return {
    games: w.k,
    moves: w.n,
    awayRate: w.a / w.n,
    awayTimeRate: w.am / w.tm,
    winRate: w.s2 / 2 / w.k,
    wins: w.s2 / 2,
    spread: Math.sqrt(Math.max(0, w.sl2 / w.n - mean * mean)),
  };
}

/**
 * 終局のたびに見る1段目の線。cum は記録の保存期間（約3か月）の全局、recent は直近 recentGames 局。
 * 累計は minGames 局から、直近は recentGames 局たまってから見る。新しい番号の早めの線は、
 * 新しい番号の early.games 局目の終局でだけ見る。当たった線をすべて返す（無ければ空）
 */
export function detectLines(
  config: FairplayLineConfig,
  cum: WindowSums,
  recent: WindowSums | null,
): FairplayLine[] {
  const hits = new Set<FairplayLine>();
  const windows: WindowSums[] = [];
  if (cum.k >= config.minGames) windows.push(cum);
  if (recent && cum.k >= config.recentGames) windows.push(recent);
  for (const w of windows) {
    const s = windowStats(w);
    if (!s) continue;
    const { away, noaway, partial } = config;
    if (
      s.moves >= away.minMoves &&
      s.awayRate >= away.awayRate &&
      s.awayTimeRate >= away.awayTimeRate &&
      s.winRate >= away.winRate
    ) {
      hits.add("away");
    }
    if (
      s.moves >= noaway.minMoves &&
      s.winRate >= noaway.winRate &&
      s.awayRate < noaway.awayRateBelow &&
      s.spread <= noaway.spreadMax
    ) {
      hits.add("noaway");
    }
    if (s.awayRate >= partial.awayRateMin && s.awayRate < partial.awayRateBelow && s.winRate >= partial.winRate) {
      hits.add("partial");
    }
  }
  const early = config.early;
  if (cum.k === early.games && cum.fresh > 0) {
    const s = windowStats(cum);
    if (
      s &&
      s.moves >= early.minMoves &&
      s.awayRate >= early.awayRate &&
      s.awayTimeRate >= early.awayTimeRate &&
      s.wins >= early.wins &&
      s.spread <= early.spreadMax
    ) {
      hits.add("early");
    }
  }
  return LINES.filter((line) => hits.has(line));
}

/** fp_lines（カンマ区切り）を読む。知らない名前は捨てる */
export function parseLines(text: string | null | undefined): FairplayLine[] {
  if (!text) return [];
  const parts = new Set(text.split(","));
  return LINES.filter((line) => parts.has(line));
}

// ---- 採点の Worker を起こす --------------------------------------------------

/** 採点の Worker（別の Worker の Durable Object）の呼び口。型は src/fairplay/index.ts の FairplayScorer */
export interface FairplayScorerStub {
  wake(uid: string, config: string): Promise<void>;
}

/** 採点の Worker を待つ上限。採点中の局の読みが終わるまで返事が遅れることがある */
const WAKE_TIMEOUT_MS = 5_000;

/**
 * 候補の人・調査中の人の終局を採点の Worker に知らせる。失敗しても投げない（次の終局でまた知らせる）。
 * 設定（FAIRPLAY_CONFIG）も一緒に渡し、採点の Worker はそれを覚えて基準（judge）に使う
 * （秘密の設定値を将棋Webの Worker の1か所だけに置くため）
 */
export async function wakeScorer(ns: DurableObjectNamespace | undefined, uid: string, config: string): Promise<void> {
  if (!ns) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const stub = ns.getByName("global") as unknown as FairplayScorerStub;
    await Promise.race([
      stub.wake(uid, config),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, WAKE_TIMEOUT_MS);
      }),
    ]);
  } catch (e) {
    console.warn(`[FAIRPLAY] wake failed: ${String(e)}`);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
