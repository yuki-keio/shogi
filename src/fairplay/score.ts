// SPDX-License-Identifier: GPL-3.0-only

// ソフト指しの自動制限の採点（やねうら王で1局の本人の手ごとの損を出す）。
// 条件は分析で基準を測ったときと同じにしてある。変えると基準が合わなくなるので、変えるときは測り直す。
//   スレッド1・USI_Hash 16・入玉宣言なし・候補手2つ／1局ごとに usinewgame と isready で探索の記憶を消す／
//   13手目以降の本人の手／5万ノードで読み、指した手が候補に無ければその手だけ2.5万ノードで読み直す／
//   候補が1つしか無い・最善が詰み・最善の点の絶対値が2000超・読み直しで指した手が返らない局面は除く／
//   1手の損 = 最善手の点 − 指した手の点 を0〜500で打ち切る（詰みは±30000として扱う）
// エンジンの読み込みは engine.ts（Worker）。この形にしてあるのは Node のテストからも同じ処理を通すため。

/** 採点のバージョン。採点の条件やエンジンを変えたら上げる（古いバージョンの採点は使わずに採点し直す） */
export const SCORER_VERSION = 1;

/** 13手目（0から数えて12手目）以降の手を採点する */
export const FIRST_SCORED_PLY = 12;
const SEARCH_NODES = 50_000;
const RESEARCH_NODES = 25_000;
const MAX_ABS_SCORE = 2000;
const MAX_LOSS = 500;
const MATE_SCORE = 30_000;

/** エンジンとのやり取り。until は cmds を送り、test に合う行が来るまでの出力（その行を含む）を返す */
export type EngineIO = {
  send(cmd: string): void;
  until(test: (line: string) => boolean, ...cmds: string[]): Promise<string[]>;
};

/** 起動直後に1回。分析と同じ順に設定する */
export async function prepareEngine(io: EngineIO): Promise<void> {
  await io.until((l) => l === "usiok", "usi");
  io.send("setoption name Threads value 1");
  io.send("setoption name USI_Hash value 16");
  io.send("setoption name EnteringKingRule value NoEnteringKing");
  await io.until((l) => l === "readyok", "isready");
  io.send("setoption name MultiPV value 2");
}

type Score = { mate: boolean; v: number };

function parseScore(line: string): Score | null {
  const m = / score (cp|mate) ([+-]?\d+)/.exec(line);
  if (!m) return null;
  if (m[1] === "cp") return { mate: false, v: Number(m[2]) };
  return { mate: true, v: m[2].startsWith("-") ? -MATE_SCORE : MATE_SCORE };
}

function pvMove(line: string): string | null {
  const m = / pv (\S+)/.exec(line);
  return m ? m[1] : null;
}

/** 候補ごとの最後の行（窓の外れを示す lowerbound / upperbound の行と、pv か score の無い行は捨てる） */
function lastLines(lines: readonly string[]): Record<number, string> {
  const by: Record<number, string> = {};
  for (const l of lines) {
    if (!l.startsWith("info") || / (lowerbound|upperbound)/.test(l) || !/ pv /.test(l) || !/ score /.test(l)) continue;
    const mp = / multipv (\d+)/.exec(l);
    by[mp ? Number(mp[1]) : 1] = l;
  }
  return by;
}

/**
 * 1局の本人の手（side: 0 = 先手・1 = 後手）を採点する。返すのは13手目以降の本人の手ごとの損で、
 * 採点から除いた手は null。手は平手の初期局面からの USI
 */
export async function scoreGame(io: EngineIO, moves: readonly string[], side: 0 | 1): Promise<(number | null)[]> {
  await io.until((l) => l === "readyok", "usinewgame", "isready");
  const out: (number | null)[] = [];
  for (let i = FIRST_SCORED_PLY; i < moves.length; i++) {
    if (i % 2 !== side) continue;
    const played = moves[i];
    const position = `position startpos moves ${moves.slice(0, i).join(" ")}`;
    const by = lastLines(await io.until((l) => l.startsWith("bestmove"), position, `go nodes ${SEARCH_NODES}`));
    const s1 = by[1] ? parseScore(by[1]) : null;
    if (!s1 || !by[2] || s1.mate || Math.abs(s1.v) > MAX_ABS_SCORE) {
      out.push(null);
      continue;
    }
    let sp: Score | null;
    if (played === pvMove(by[1])) {
      sp = s1;
    } else if (played === pvMove(by[2])) {
      sp = parseScore(by[2]);
    } else {
      const again = await io.until(
        (l) => l.startsWith("bestmove"),
        position,
        `go nodes ${RESEARCH_NODES} searchmoves ${played}`,
      );
      const best = again[again.length - 1]?.split(" ")[1];
      const line = lastLines(again)[1];
      // 指せない手・既定では作られない手（角・飛・歩の不成）は答えが指した手にならないので除く
      sp = best === played && line && pvMove(line) === played ? parseScore(line) : null;
    }
    out.push(sp ? Math.max(0, Math.min(MAX_LOSS, s1.v - sp.v)) : null);
  }
  return out;
}
