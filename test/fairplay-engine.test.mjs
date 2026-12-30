// SPDX-License-Identifier: GPL-3.0-only

// ソフト指しの採点（src/fairplay/score.ts）を、本物のやねうら王で動かす。
// スタックを縮めた WASM（scripts/fairplay/patch-engine.mjs）が、元の WASM と同じ損を出すことと、
// メモリが Workers の上限より十分小さいことを確かめる。

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { patchEngine, SOURCE } from "../scripts/fairplay/patch-engine.mjs";
import { prepareEngine, scoreGame } from "../src/fairplay/score.ts";

const require = createRequire(import.meta.url);
const factory = require("../src/fairplay/yaneuraou/yaneuraou.js");

// 振り飛車の序盤（30手）。13手目以降の先手・後手それぞれ9手ずつを採点する
const MOVES = (
  "7g7f 3c3d 2g2f 4c4d 2f2e 2b3c 3i4h 8b4b 5i6h 5a6b 6h7h 6b7b 5g5f 7b8b 4h5g " +
  "3a3b 6i5h 9c9d 9g9f 4a5b 7i6h 3b4c 8h7g 7a7b 7h8h 5c5d 9i9h 4c5c 8h9i 6a6b"
).split(" ");

async function startEngine(bytes) {
  const module = new WebAssembly.Module(bytes);
  let memory = null;
  const engine = await factory({
    instantiateWasm(imports, done) {
      const instance = new WebAssembly.Instance(module, imports);
      memory = instance.exports.memory;
      done(instance, module);
      return instance.exports;
    },
  });
  if (engine.ready) await engine.ready;
  let waiter = null;
  let lines = [];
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
  const io = {
    send: (cmd) => engine.postMessage(cmd),
    until: (testLine, ...cmds) =>
      new Promise((resolve) => {
        lines = [];
        waiter = { test: testLine, resolve };
        for (const cmd of cmds) engine.postMessage(cmd);
      }),
  };
  await prepareEngine(io);
  return { io, memoryBytes: () => memory.buffer.byteLength };
}

test("refuses to patch an engine other than the one the thresholds were measured with", () => {
  const changed = Buffer.from(readFileSync(SOURCE));
  changed[changed.length - 1] ^= 1;
  assert.throws(() => patchEngine(changed), /測り直して/);
});

test("the patched engine scores exactly like the original and fits in memory", async (t) => {
  // エンジンは経過時間で読み方を変えるので、マシンが遅いと結果がぶれる。計算中に時計が進まない Workers に合わせて止める
  t.mock.method(process, "hrtime", () => [0, 0]);
  const source = readFileSync(SOURCE);
  const original = await startEngine(source);
  const patched = await startEngine(patchEngine(source));
  for (const side of [0, 1]) {
    const a = await scoreGame(original.io, MOVES, side);
    const b = await scoreGame(patched.io, MOVES, side);
    assert.equal(a.length, 9);
    assert.deepEqual(b, a);
    assert.ok(a.every((loss) => loss === null || (Number.isInteger(loss) && loss >= 0 && loss <= 500)));
    assert.ok(a.some((loss) => loss !== null));
  }
  assert.ok(patched.memoryBytes() < 100 * 1024 * 1024, `patched: ${patched.memoryBytes()}`);
  assert.ok(original.memoryBytes() > 128 * 1024 * 1024);
});
