// SPDX-License-Identifier: GPL-3.0-only

// やねうら王 WASM を Worker の中で動かす（採点の条件は score.ts）。
// 読み込みの JS は ./yaneuraou/ のコピー（採点の基準を測ったときのサイト同梱のエンジン。Emscripten の出力で CommonJS）、
// WASM はそのコピーのスタックを縮めたもの（scripts/fairplay/patch-engine.mjs が wrangler の build.command で作る）。
// Workers は実行中に WASM を組み立てられないので、取り込み済みのモジュールを instantiateWasm で渡す。
// Workers の中では処理中に時計が進まないが、読みはノード数で止めるので結果は変わらない。

import factory from "./yaneuraou/yaneuraou.js";
import wasmModule from "../../.wrangler/fairplay-engine/yaneuraou.wasm";
import { prepareEngine, type EngineIO } from "./score";

type EmscriptenEngine = {
  ready?: Promise<unknown>;
  postMessage(cmd: string): void;
  addMessageListener(listener: (line: string) => void): void;
};

/** 1回のやり取りを待つ上限。読みは数百ミリ秒で終わるので、これを超えたらエンジンが壊れているとみなす */
const REPLY_TIMEOUT_MS = 60_000;

/** エンジンを起動して、採点の設定まで済ませる */
export async function createEngine(): Promise<EngineIO> {
  const engine = (await (factory as (opts: object) => Promise<EmscriptenEngine>)({
    instantiateWasm(
      imports: WebAssembly.Imports,
      done: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void,
    ) {
      const instance = new WebAssembly.Instance(wasmModule, imports);
      done(instance, wasmModule);
      return instance.exports;
    },
  })) as EmscriptenEngine;
  if (engine.ready) await engine.ready;
  let waiter: { test: (line: string) => boolean; resolve: (lines: string[]) => void } | null = null;
  let lines: string[] = [];
  engine.addMessageListener((line) => {
    lines.push(line);
    if (waiter && waiter.test(line)) {
      const w = waiter;
      waiter = null;
      const out = lines;
      lines = [];
      w.resolve(out);
    }
  });
  const io: EngineIO = {
    send: (cmd) => engine.postMessage(cmd),
    until: (test, ...cmds) =>
      new Promise<string[]>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiter = null;
          reject(new Error(`engine did not reply to: ${cmds.join(" / ")}`));
        }, REPLY_TIMEOUT_MS);
        lines = [];
        waiter = {
          test,
          resolve: (out) => {
            clearTimeout(timer);
            resolve(out);
          },
        };
        for (const cmd of cmds) engine.postMessage(cmd);
      }),
  };
  await prepareEngine(io);
  return io;
}
