// SPDX-License-Identifier: GPL-3.0-only

// Emscripten の読み込み JS は Node で動くときだけ require("fs") / require("path") を使う。
// Worker では通らない道なので、wrangler.fairplay.jsonc の alias でこの空のモジュールに差し替えて束ねる
export default {};
