// SPDX-License-Identifier: GPL-3.0-only

// 表示名のNG語の辞書のテスト。
// リバーシ由来のケーステーブル（test/fixtures/name_filter_cases.json）どおりに検知・許容すること。
// ※日本語文字のNGケースだけは対象外。JP_WORDS辞書は移植していない（表示名が半角英数字と _ - . に
//   制限されるため、日本語は辞書に到達しない）

import { describe, expect, it } from "vitest";
import cases from "./fixtures/name_filter_cases.json";
import { isProfane } from "../src/worker/name_filter";

// このアプリの辞書に到達しない入力の判別。表示名は normalizeDisplayName が
// NFKC → 半角英数字と _ - . 以外を除去、の順で整えてから辞書と照合するので、
// 日本語（JP_WORDS 未移植）も記号 leet（"$hit" "f@ck"）も辞書まで届かない。
// 判定は NFKC 後に行う（"ｓｈｉｎｅ" は "shine" になって届くので対象外にしない）。
const STRIPPED_BEFORE_FILTER = (input: string): boolean =>
  /[^A-Za-z0-9_\-.]/.test(input.normalize("NFKC"));

describe("name filter (case table)", () => {
  it("detects every NG case (except inputs stripped before the filter)", () => {
    for (const input of cases.ng) {
      if (STRIPPED_BEFORE_FILTER(input)) continue;
      expect(isProfane(input), `should be NG: ${JSON.stringify(input)}`).toBe(true);
    }
  });

  it("passes every OK case", () => {
    for (const input of cases.ok) {
      expect(isProfane(input), `should be OK: ${JSON.stringify(input)}`).toBe(false);
    }
  });
});
