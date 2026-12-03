// SPDX-License-Identifier: GPL-3.0-only

// wrangler が取り込む WASM（WebAssembly.Module として渡される）と、型の無い Emscripten の読み込み JS
declare module "*.wasm" {
  const module: WebAssembly.Module;
  export default module;
}
declare module "*/yaneuraou.js" {
  const factory: unknown;
  export default factory;
}
