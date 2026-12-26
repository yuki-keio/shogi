// SPDX-License-Identifier: GPL-3.0-only

// 戦績のいちばん上の対局に添える終局図。保存した棋譜を最後まで並べて SVG で描く。
// 対局の判定に使う本体（合法手・千日手・詰みの確認）は重いので読み込まない。保存済みの棋譜なので、指せる手かは確かめない
import { handicapRemovedSquares, normalizeInitialPosition } from '../shared/initial_position.ts';

type Piece = { type: string; sente: boolean; promoted: boolean };
const KANJI: Record<string, string> = { P: '歩', L: '香', N: '桂', S: '銀', G: '金', B: '角', R: '飛' };
const PROMOTED: Record<string, string> = { P: 'と', L: '杏', N: '圭', S: '全', B: '馬', R: '竜' };

/** 81マスの駒と、最後に動いた駒のマス。番号は左上（9一）から右へ */
export function finalBoard(moves: readonly string[], initial?: unknown): { cells: (Piece | null)[]; last: number } {
  const cells: (Piece | null)[] = Array(81).fill(null);
  const put = (x: number, y: number, type: string, sente: boolean) => { cells[y * 9 + x] = { type, sente, promoted: false }; };
  [...'LNSGKGSNL'].forEach((type, x) => { put(x, 0, type, false); put(x, 8, type, true); });
  put(1, 1, 'R', false); put(7, 1, 'B', false); put(1, 7, 'B', true); put(7, 7, 'R', true);
  for (let x = 0; x < 9; x++) { put(x, 2, 'P', false); put(x, 6, 'P', true); }
  for (const { x, y } of handicapRemovedSquares(initial)) cells[y * 9 + x] = null;
  const at = (square: string) => (square.charCodeAt(1) - 97) * 9 + 9 - +square[0];
  let sente = normalizeInitialPosition(initial).firstPlayer === 'sente';
  let last = -1;
  for (const move of moves) {
    last = at(move.slice(2, 4));
    if (move[1] === '*') cells[last] = { type: move[0], sente, promoted: false };
    else {
      const from = at(move), piece = cells[from];
      cells[last] = piece && { ...piece, promoted: piece.promoted || move.endsWith('+') };
      cells[from] = null;
    }
    sente = !sente;
  }
  return { cells, last };
}

const CELL = 20, FRAME = 3, SIZE = CELL * 9 + FRAME * 2; // SVG の中の単位
const GRID = Array.from({ length: 8 }, (_, i) => `M${FRAME + (i + 1) * CELL} ${FRAME}v${CELL * 9}M${FRAME} ${FRAME + (i + 1) * CELL}h${CELL * 9}`).join('');

/** flip は自分が後手のとき。対局中の画面と同じく、自分の側を下にする */
export function finalBoardSvg(moves: readonly string[], initial?: unknown, flip = false): string {
  const { cells, last } = finalBoard(moves, initial);
  const n = (v: number) => +v.toFixed(1);
  let body = '', base = '', text = '', lit = '';
  cells.forEach((p, i) => {
    const j = flip ? 80 - i : i;
    const left = FRAME + (j % 9) * CELL, top = FRAME + Math.floor(j / 9) * CELL, x = left + CELL / 2, y = top + CELL / 2;
    if (i === last) lit = `<path d="M${left} ${top}h${CELL}v${CELL}h-${CELL}Z" fill="#ffe27a"/>`;
    if (!p) return;
    const up = p.sente !== flip, d = up ? 1 : -1;
    body += `M${x} ${n(y - d * 9.5)}L${n(x + 7.8)} ${n(y - d * 6.2)}L${n(x + 8.8)} ${n(y + d * 9.2)}H${n(x - 8.8)}L${n(x - 7.8)} ${n(y - d * 6.2)}Z`;
    base += `M${n(x - 8.8)} ${n(y + d * 8.7)}h17.6`;
    const name = p.type === 'K' ? p.sente ? '玉' : '王' : (p.promoted ? PROMOTED : KANJI)[p.type];
    text += `<text x="${x}" y="${n(y + 6)}"${p.promoted ? ' fill="#d4002c"' : ''}${up ? '' : ` transform="rotate(180 ${x} ${y})"`}>${name}</text>`;
  });
  return `<svg class="board" viewBox="0 0 ${SIZE} ${SIZE}" aria-hidden="true"><path d="M0 0h${SIZE}v${SIZE}H0Z" fill="#5c3d2e"/><path d="M${FRAME} ${FRAME}h${CELL * 9}v${CELL * 9}H${FRAME}Z" fill="#dcb27c"/>${lit}<path d="${GRID}" stroke="#927653" stroke-width=".9"/><path d="${body}" fill="#fff1cb"/><path d="${base}" stroke="#805b32" stroke-width="1.1"/><g font-size="14.8" text-anchor="middle" fill="#28241f">${text}</g></svg>`;
}
