// SPDX-License-Identifier: GPL-3.0-only

import type { MatchRoom } from "./match_room";
import type { Matchmaker } from "./matchmaker";

export interface Env {
  ASSETS: Fetcher;
  MATCH_ROOM: DurableObjectNamespace<MatchRoom>;
  MATCHMAKER: DurableObjectNamespace<Matchmaker>;
  DB: D1Database;
  // だれかと対戦の対局記録だけを入れる別の D1（game_record.ts）
  RECORDS: D1Database;
  // 記録の控えだけを入れる別の D1（backup.ts）
  BACKUP: D1Database;
  // Set via `wrangler secret put TOKEN_SECRET` (local: .dev.vars).
  TOKEN_SECRET: string;
  // フィードバックが届いたことを知らせる先（送るのはサイト名と投稿の番号だけ）。
  // Set via `wrangler secret put FEEDBACK_ORCA_WEBHOOK_URL`. .dev.vars には書かない（手元の送信で本物に届くため）。
  // Optional: when unset, feedback is stored in D1 but no notification is sent.
  FEEDBACK_ORCA_WEBHOOK_URL?: string;
  // 詰将棋の毎日のジョブを起動できなかったときの通知先。
  // Set via `wrangler secret put DISCORD_WEBHOOK_URL` (local: .dev.vars).
  // Optional: when unset, no alert is sent.
  DISCORD_WEBHOOK_URL?: string;
  // フィードバックの審査に使っていた鍵。今は読んでいない
  ANTHROPIC_API_KEY?: string;
  // ソフト指しの自動制限の線と基準（JSON。fairplay.ts）。Set via `wrangler secret put FAIRPLAY_CONFIG`.
  // Optional: when unset, nobody becomes a candidate or is restricted.
  FAIRPLAY_CONFIG?: string;
  // 採点の Worker（web-shogi-fairplay）の Durable Object。手元やテストで動いていなければ呼べないだけ
  FAIRPLAY?: DurableObjectNamespace;
  // 詰将棋の毎日のジョブを起動する GitHub のトークン（tsume_dispatch.ts）。Set via `wrangler secret put GITHUB_DISPATCH_TOKEN`.
  // このリポジトリの Actions の書き込みだけを許したもの。Optional: when unset, the job runs only on GitHub's own schedule.
  GITHUB_DISPATCH_TOKEN?: string;
}
