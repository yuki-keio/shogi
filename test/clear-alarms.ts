// SPDX-License-Identifier: GPL-3.0-only

import { env, listDurableObjectIds, runInDurableObject } from "cloudflare:test";
import { beforeEach } from "vitest";
import { getFn, setFn } from "vitest/suite";

// 保存した内容はテストごとに巻き戻るが、設定済みのアラームは巻き戻らず、後のテストの最中に鳴る。
// 巻き戻しの最中に鳴ると「Failed to pop isolated storage stack frame」でファイルごと止まるので、
// テストが動かした部屋とマッチングのアラームを、テストの終わりに消す。
// 巻き戻しは afterEach より先に済んでしまうため、afterEach ではなくテスト本体の最後に足している
async function clearAlarms<T extends Rpc.DurableObjectBranded>(namespace: DurableObjectNamespace<T>): Promise<void> {
  // 一覧を取る関数は、型の付いた名前空間（DurableObjectNamespace<MatchRoom> など）を受け取れない
  for (const id of await listDurableObjectIds(namespace as unknown as DurableObjectNamespace)) {
    await runInDurableObject(namespace.get(id), (_instance, state) => state.storage.deleteAlarm());
  }
}

const wrapped = new WeakSet<object>();

beforeEach(({ task }) => {
  // やり直し（retry）のたびに beforeEach は呼ばれるので、包むのは1回だけ
  if (wrapped.has(task)) return;
  wrapped.add(task);
  const run = getFn(task);
  const clear = async () => {
    await clearAlarms(env.MATCH_ROOM);
    await clearAlarms(env.MATCHMAKER);
  };
  setFn(task, async () => {
    try {
      await run();
    } catch (e) {
      // 本体の失敗を、片付けの失敗で上書きしない
      await clear().catch(() => {});
      throw e;
    }
    await clear();
  });
});
