// SPDX-License-Identifier: GPL-3.0-only

// 詰将棋の毎日のジョブ（GitHub Actions の tsume-daily.yml）を、Worker の定期実行から起動する。
// GitHub の予約実行（schedule）は予定から数時間〜半日遅れて始まる日が多く、
// 「今日の問題」の切り替えと公式Xの予約がそのぶん遅れていたため。
// 予約実行は予備として残してあり、その日の分が済んでいればワークフローの側で何もしない。

const DISPATCH_URL =
  "https://api.github.com/repos/yuki-keio/shogi/actions/workflows/tsume-daily.yml/dispatches";
const ATTEMPTS = 3;
const RETRY_DELAY_MS = 60_000;

/**
 * ジョブを起動する。成功なら null、だめなら理由の文面を返す（投げない）。
 * GitHub が一時的に落ちているとき（5xx・429・通信の失敗）だけ間を置いて送り直す。
 * トークンの期限切れや権限の不足は送り直しても直らないので、すぐ諦める。
 */
export async function dispatchTsumeDaily(
  token: string,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<string | null> {
  let failure = "";
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    if (attempt > 1) await wait(RETRY_DELAY_MS);
    try {
      const response = await fetch(DISPATCH_URL, {
        method: "POST",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "X-GitHub-Api-Version": "2026-03-10",
          "User-Agent": "web-shogi-worker",
        },
        // 定期の起動の印。同じ日に2回起動されても（Cron は「ちょうど1回」を保証しない）2回目は何もしない
        body: JSON.stringify({ ref: "main", inputs: { skip_if_done: "true" } }),
        // 応答が無いまま止まると、送り直しも失敗の知らせもできずに打ち切られるため
        signal: AbortSignal.timeout(30_000),
      });
      if (response.ok) return null;
      failure = `HTTP ${response.status} ${(await response.text()).slice(0, 300)}`;
      if (response.status < 500 && response.status !== 429) break;
    } catch (e) {
      failure = String(e);
    }
  }
  return failure;
}
