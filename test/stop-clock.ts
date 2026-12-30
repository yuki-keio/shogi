// SPDX-License-Identifier: GPL-3.0-only

import { afterEach, beforeEach, vi } from "vitest";

/**
 * この describe のあいだ、時計を1時間先で止める。
 * マシンが混んでいると、1秒の猶予や5秒の開始待ちを過ぎたり、終局の1秒後に部屋のアラームが自分で鳴って、
 * runDurableObjectAlarm() より先に保存を始めたりするため。
 * 今の時刻で止めると、過去の時刻になったアラームが鳴り続けるので、先の時刻にする
 */
export function stopClock(): void {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 3_600_000 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
}
