// SPDX-License-Identifier: GPL-3.0-only

// 使った技の控え。値は「1」に続けて使った技の id をカンマでつないだもの（「1」だけなら、使った技はまだ無いか分からない）。
// 記録（IndexedDB）は読み終わるまで時間がかかるので、戦績と技図鑑のページは head の小さなスクリプトでこれを読み、
// 使用回数などの欄の場所を最初から取っておく。無くても表示は変わらず、本文が後から少しずれるだけ
const KEY = 'shogi_waza_used';

/** 1局以上の記録があるときは使った技の id を渡す。記録が無ければ null */
export function writeUsedWaza(ids: readonly string[] | null): void {
  try {
    if (ids) localStorage.setItem(KEY, ['1', ...ids].join());
    else localStorage.removeItem(KEY);
  } catch { /* 場所を先に取れないだけ */ }
}

/** 対局を1つ保存したときに、その対局の技を足す */
export function addUsedWaza(ids: readonly string[]): void {
  try {
    writeUsedWaza([...new Set([...(localStorage.getItem(KEY) || '1').split(',').slice(1), ...ids])]);
  } catch { /* 場所を先に取れないだけ */ }
}
