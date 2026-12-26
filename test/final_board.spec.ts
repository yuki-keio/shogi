// SPDX-License-Identifier: GPL-3.0-only

// 戦績の終局図（src/records/final_board.ts）は対局の判定本体を読み込まずに並べ直しているので、本体と同じ局面になることを確かめる。

import { describe, expect, it } from "vitest";
import { finalBoard } from "../src/records/final_board";
import { HANDICAPS } from "../src/shared/initial_position";
import {
  applyMove, calculateDropLocations, calculateValidMoves, CAPTURED_ORDER, createInitialGameState, SENTE, type GameState, type Move,
} from "../src/worker/shogi_engine";

const LETTERS: Record<string, string> = { OU: "K", HI: "R", KA: "B", KI: "G", GI: "S", KE: "N", KY: "L", FU: "P" };

/** 種を決めて選んだ合法手だけの対局。毎回同じ手順になる */
function playout(initial: unknown, seed: number, plies: number): GameState {
  let state = createInitialGameState(initial);
  const random = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  while (state.usiMoveHistory.length < plies) {
    const moves: Move[] = [];
    state.board.forEach((row, fromY) => row.forEach((piece, fromX) => {
      if (piece?.owner !== state.currentPlayer) return;
      for (const to of calculateValidMoves(fromX, fromY, piece, state.board)) {
        for (const promote of [true, false]) moves.push({ type: "move", fromX, fromY, toX: to.x, toY: to.y, promote });
      }
    }));
    for (const pieceType of CAPTURED_ORDER) {
      if (!state.capturedPieces[state.currentPlayer][pieceType]) continue;
      for (const to of calculateDropLocations(pieceType, state.currentPlayer, state.board, state.capturedPieces)) moves.push({ type: "drop", pieceType, toX: to.x, toY: to.y });
    }
    // 成れない手などは本体が断るので、通る手に当たるまで選び直す
    let next: ReturnType<typeof applyMove> | null = null;
    while (!next && moves.length) {
      try { next = applyMove(state, moves.splice(random(moves.length), 1)[0]); } catch { /* 選び直す */ }
    }
    if (!next || next.gameOver) return next ? next.state : state;
    state = next.state;
  }
  return state;
}

/** 並べ直した盤が本体の盤と同じか。指し手も返す */
function compare(initial: unknown, seed: number, plies: number): string[] {
  const state = playout(initial, seed, plies);
  const { cells, last } = finalBoard(state.usiMoveHistory, initial);
  expect(cells).toEqual(state.board.flat().map(piece => piece && {
    type: LETTERS[piece.type.replace("+", "")], sente: piece.owner === SENTE, promoted: piece.type.startsWith("+"),
  }));
  expect(last).toBe(state.lastMove!.y * 9 + state.lastMove!.x);
  return state.usiMoveHistory;
}

describe("終局図", () => {
  it("平手の対局を最後まで並べると、対局の本体と同じ局面になる", () => {
    const moves = [1, 2, 3].flatMap(seed => compare(undefined, seed, 120));
    expect(moves.some(move => move.includes("*"))).toBe(true);
    expect(moves.some(move => move.endsWith("+"))).toBe(true);
  });

  it("駒落ちはどれも、減らした駒と手番が合う", () => {
    for (const { id } of HANDICAPS) compare({ handicap: id }, 1, 11);
  });
});
