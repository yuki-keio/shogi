// SPDX-License-Identifier: GPL-3.0-only

// ソフト指しの採点の Worker（wrangler.fairplay.jsonc）が使うやねうら王 WASM を作る。
// 元にするのは src/fairplay/yaneuraou/ のコピー（採点の基準を測ったときのサイト同梱の yaneuraou/sse42/ と同じもの。
// サイトの AI のエンジンを差し替えても採点が変わらないよう、採点の Worker 用に別に持つ）。
// この WASM はスタックに64MBを取り、USI_Hash 16 で読むと線形メモリが
// 約140MBになって Workers のメモリ上限（1つの実行環境あたり128MB）を超える。実際に使うスタックは
// 長い対局を全局面読んでも0.5MB未満なので、スタックの上端とヒープの始まりを8MBの位置へ書き換える
// （WASM の中の2か所の数値だけ。読みの結果は元の WASM と変わらない）。
// 🔴 コピーの WASM が変わったら止める。採点の基準は、この WASM で測った値に合わせてあるため（差し替えたら測り直す）。
//
// 使い方: node scripts/fairplay/patch-engine.mjs   （wrangler が build.command として呼ぶ）

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const SOURCE = join(ROOT, "src", "fairplay", "yaneuraou", "yaneuraou.wasm");
export const OUTPUT = join(ROOT, ".wrangler", "fairplay-engine", "yaneuraou.wasm");

const SOURCE_SHA256 = "3bf5dfde3a6b5fead9f9b04e2b8a2f84ea9bc17646d199a31e2cad65fbfeb832";
/** 元の WASM のスタックの上端（= ヒープの始まり）。スタックの下端はここから64MB下 */
const OLD_STACK_TOP = 68207136;
const OLD_STACK_SIZE = 64 * 1024 * 1024;
const NEW_STACK_SIZE = 8 * 1024 * 1024;

/** 4バイト固定長の符号付き LEB128（i32.const の即値。元と同じ長さで書き換えるため） */
function sleb4(value) {
  const out = [];
  for (let i = 0; i < 4; i++) {
    let byte = value & 0x7f;
    value >>= 7;
    if (i < 3) byte |= 0x80;
    out.push(byte);
  }
  return Buffer.from(out);
}

function indexOfOnce(buffer, needle, label) {
  const at = buffer.indexOf(needle);
  if (at < 0 || buffer.indexOf(needle, at + 1) >= 0) throw new Error(`patch-engine: ${label} が1か所に決まらない`);
  return at;
}

/** 元の WASM のバイト列から、スタックを縮めた WASM のバイト列を作る */
export function patchEngine(source) {
  const sha = createHash("sha256").update(source).digest("hex");
  if (sha !== SOURCE_SHA256) {
    throw new Error(
      `patch-engine: src/fairplay/yaneuraou/yaneuraou.wasm が採点の基準を測ったものと違う（sha256 ${sha}）。` +
        "採点の結果が変わるので、基準を測り直してからこのスクリプトを直すこと",
    );
  }
  const out = Buffer.from(source);
  const newTop = OLD_STACK_TOP - OLD_STACK_SIZE + NEW_STACK_SIZE;
  // 1) スタックポインタ（global 0）の初期値: i32.const OLD_STACK_TOP
  const global = indexOfOnce(out, Buffer.concat([Buffer.from([0x41]), sleb4(OLD_STACK_TOP)]), "スタックの上端");
  sleb4(newTop).copy(out, global + 1);
  // 2) ヒープの始まり（データ領域に置かれた sbrk の初期値。4バイトのリトルエンディアン）
  const le = Buffer.alloc(4);
  le.writeInt32LE(OLD_STACK_TOP);
  out.writeInt32LE(newTop, indexOfOnce(out, le, "ヒープの始まり"));
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const patched = patchEngine(readFileSync(SOURCE));
  mkdirSync(dirname(OUTPUT), { recursive: true });
  writeFileSync(OUTPUT, patched);
  console.log(`patch-engine: ${OUTPUT}`);
}
