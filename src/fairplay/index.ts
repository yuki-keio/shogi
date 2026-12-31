// SPDX-License-Identifier: GPL-3.0-only

// ソフト指しの採点の Worker（web-shogi-fairplay。設定は wrangler.fairplay.jsonc）。
// Durable Object FairplayScorer（"global" の1つだけ）が、将棋Webの MatchRoom から候補の人・通報された人の終局を
// wake(uid) で受け取り、アラームで1回に1局ずつ採点して判定する（scorer.ts）。
// 将棋Webと別の Worker にしてあるのは、エンジンが約86MBを使い、同じ実行環境（isolate）に対局部屋や
// Matchmaker がいるとメモリの上限（128MB）を巻き込んで超えうるため。
// 基準は将棋Webの秘密の設定値 FAIRPLAY_CONFIG の judge。MatchRoom が wake のたびに渡すものを覚えて使う
// （秘密の設定値は将棋Webの Worker の1か所だけに置く）。読めなければ何もしない。

import { DurableObject } from "cloudflare:workers";
import { parseReportRule } from "../worker/fairplay";
import { parseJudgeConfig } from "../worker/fairplay_judge";
import { jstDateKey } from "../worker/rating";
import { createEngine } from "./engine";
import { scoreGame, type EngineIO } from "./score";
import { processCandidate } from "./scorer";

export interface FairplayEnv {
  DB: D1Database;
  RECORDS: D1Database;
}

/** 1日に採点する局の上限（不具合で候補が増えたときの歯止め。超えたら翌日に回す） */
const DAILY_GAMES = 1_000;
/** 1局採点したら、次の1局までの間 */
const NEXT_STEP_MS = 1_000;
/** D1 やエンジンの失敗のあと、やり直すまでの間 */
const RETRY_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** 採点の試みの記録（鍵に uid を含む）を残す期間。途中で候補でも調査中でもなくなった人の分が残り続けないように消す */
const ATTEMPT_KEEP_MS = 7 * DAY_MS;
/** 受け取る設定の長さの上限（JSON は1KB足らず） */
const MAX_CONFIG_LENGTH = 16_384;
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

export class FairplayScorer extends DurableObject<FairplayEnv> {
  private engine: EngineIO | null = null;

  constructor(ctx: DurableObjectState, env: FairplayEnv) {
    super(ctx, env);
    // queue = 終局を知らされた候補の人・調査中の人（古い順に見る）/ attempt = 局ごとの採点の試み / daily = 日ごとに採点した局数 /
    // setting = 最後に受け取った設定（key = 'config'）
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS queue (uid TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS setting (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS attempt (key TEXT PRIMARY KEY, n INTEGER NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS daily (day TEXT PRIMARY KEY, n INTEGER NOT NULL);
    `);
  }

  /** 候補の人・調査中の人が対局を終えた（または候補・調査中になった）。将棋Webの MatchRoom が、その時点の設定と一緒に呼ぶ */
  async wake(uid: string, config: string): Promise<void> {
    if (typeof uid !== "string" || uid.length === 0 || uid.length > 64) return;
    if (typeof config === "string" && config.length <= MAX_CONFIG_LENGTH) {
      this.ctx.storage.sql.exec("INSERT OR REPLACE INTO setting (key, value) VALUES ('config', ?)", config);
    }
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO queue (uid, at) VALUES (?, ?)", uid, Date.now());
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + NEXT_STEP_MS);
  }

  async alarm(): Promise<void> {
    const stored = this.ctx.storage.sql
      .exec<{ value: string }>("SELECT value FROM setting WHERE key = 'config'")
      .toArray()[0]?.value;
    const config = parseJudgeConfig(stored);
    // 設定が無ければ何もしない（待っている人は残し、次の wake でまた起きる）
    if (!config) return;
    const now = Date.now();
    const day = jstDateKey(now);
    this.ctx.storage.sql.exec("DELETE FROM daily WHERE day <> ?", day);
    this.ctx.storage.sql.exec("DELETE FROM attempt WHERE at < ?", now - ATTEMPT_KEEP_MS);
    const done = this.ctx.storage.sql.exec<{ n: number }>("SELECT n FROM daily WHERE day = ?", day).toArray()[0]?.n ?? 0;
    if (done >= DAILY_GAMES) {
      const nextDay = (Math.floor((now + JST_OFFSET_MS) / DAY_MS) + 1) * DAY_MS - JST_OFFSET_MS;
      await this.ctx.storage.setAlarm(nextDay);
      return;
    }
    const queue = this.ctx.storage.sql.exec<{ uid: string }>("SELECT uid FROM queue ORDER BY at LIMIT 100").toArray();
    for (const { uid } of queue) {
      let result;
      try {
        result = await processCandidate(
          {
            db: this.env.DB,
            records: this.env.RECORDS,
            config,
            report: parseReportRule(stored),
            now,
            score: (moves, side) => this.score(moves, side),
            attempts: {
              bump: async (key) => {
                const n = this.ctx.storage.sql.exec<{ n: number }>("SELECT n FROM attempt WHERE key = ?", key).toArray()[0]?.n ?? 0;
                this.ctx.storage.sql.exec(
                  "INSERT OR REPLACE INTO attempt (key, n, at) VALUES (?, ?, ?)",
                  key,
                  n + 1,
                  Date.now(),
                );
                // 読みの途中で実行環境ごと落ちても数えた回数が残るよう、読む前に書き込みを確定させる
                await this.ctx.storage.sync();
                return n;
              },
              clear: (key) => {
                this.ctx.storage.sql.exec("DELETE FROM attempt WHERE key = ?", key);
              },
            },
          },
          uid,
        );
      } catch (e) {
        console.warn(`[FAIRPLAY] scoring failed: ${String(e)}`);
        this.engine = null;
        await this.ctx.storage.setAlarm(Date.now() + RETRY_MS);
        return;
      }
      if (result === "scored") {
        this.ctx.storage.sql.exec(
          "INSERT INTO daily (day, n) VALUES (?, 1) ON CONFLICT (day) DO UPDATE SET n = n + 1",
          day,
        );
        await this.ctx.storage.setAlarm(Date.now() + NEXT_STEP_MS);
        return;
      }
      if (result === "changed") {
        await this.ctx.storage.setAlarm(Date.now() + NEXT_STEP_MS);
        return;
      }
      this.ctx.storage.sql.exec("DELETE FROM queue WHERE uid = ?", uid);
    }
  }

  private async score(moves: string[], side: 0 | 1): Promise<(number | null)[]> {
    if (!this.engine) this.engine = await createEngine();
    return scoreGame(this.engine, moves, side);
  }
}

export default {
  async fetch(): Promise<Response> {
    return new Response(null, { status: 404 });
  },
} satisfies ExportedHandler<FairplayEnv>;
