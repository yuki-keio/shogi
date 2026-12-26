// SPDX-License-Identifier: GPL-3.0-only

// だれかと対戦で使った戦法を player_rating.strat に残す（戦法ごとの順位用）。

import { replayUsiMoves } from "../kifu/replay.ts";
import { WAZA_CONFIG } from "../waza/config.ts";
import { scanWaza } from "../waza/index.ts";
import type { AnyWazaId } from "../waza/types.ts";
import { GOTE, SENTE, type Player } from "./shogi_engine.ts";

// 🔴 保存済みの記録の意味が変わるので、文字を付け替えないこと
const CODES: Partial<Record<AnyWazaId, string>> = {
  shiken_bisha: "a",
  naka_bisha: "b",
  sanken_bisha: "c",
  ishida_ryu: "c",
  mukai_bisha: "d",
  migi_shiken_bisha: "e",
  bogin: "f",
  kakugawari: "g",
};
const KEEP_GAMES = 30;

/** 先手・後手それぞれが最初に組んだ戦法の文字 */
export function firstStrategies(moves: readonly string[]): Partial<Record<Player, string>> {
  const opening = moves.slice(0, WAZA_CONFIG.strategyMaxPly);
  const first: Partial<Record<Player, string>> = {};
  for (const hit of scanWaza(opening, replayUsiMoves(opening)).hits) {
    first[hit.player] ??= CODES[hit.id];
  }
  return first;
}

export async function saveStrategies(
  db: D1Database,
  uids: { sente: string; gote: string },
  moves: readonly string[],
): Promise<void> {
  const first = firstStrategies(moves);
  const updates = [[uids.sente, first[SENTE]], [uids.gote, first[GOTE]]]
    .filter(([, code]) => code)
    .map(([uid, code]) =>
      db.prepare(`UPDATE player_rating SET strat = substr(?2 || strat, 1, ${KEEP_GAMES}) WHERE uid = ?1`).bind(uid, code));
  if (updates.length > 0) await db.batch(updates);
}
