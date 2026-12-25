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
  // 運営者への通知先（notify.ts）。詰将棋の毎日のジョブを起動できなかったときと、表示名の審査が上限に達したとき・失敗が続いたときに使う。
  // Set via `wrangler secret put DISCORD_WEBHOOK_URL` (local: .dev.vars).
  // Optional: when unset, no alert is sent.
  DISCORD_WEBHOOK_URL?: string;
  // 表示名の審査（name_review.ts）で Claude API を呼ぶ鍵。Set via `wrangler secret put ANTHROPIC_API_KEY`. .dev.vars には書かない（手元の確認で本物を呼ばないため）。
  // Optional: when unset, names are never sent to the API; saved verdicts and the word list still apply.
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
