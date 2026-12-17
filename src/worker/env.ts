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
  // Set via `wrangler secret put DISCORD_WEBHOOK_URL` (local: .dev.vars).
  // Optional: when unset, feedback is stored in D1 but no notification is sent.
  DISCORD_WEBHOOK_URL?: string;
  // Set via `wrangler secret put ANTHROPIC_API_KEY` (local: .dev.vars).
  // Optional: when unset, feedback is not reviewed and every post is notified as is.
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
