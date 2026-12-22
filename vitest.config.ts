// SPDX-License-Identifier: GPL-3.0-only

import { readFileSync } from "node:fs";
import path from "node:path";
import {
  defineWorkersConfig,
  readD1Migrations,
} from "@cloudflare/vitest-pool-workers/config";

export default defineWorkersConfig(async () => {
  const migrations = await readD1Migrations(path.join(__dirname, "migrations"));
  const recordsMigrations = await readD1Migrations(path.join(__dirname, "migrations-records"));
  const backupMigrations = await readD1Migrations(path.join(__dirname, "migrations-backup"));
  // ソフト指しの自動制限の線と基準。テストでは架空の値を使う（本物は秘密の設定値で、リポジトリに置かない）
  const fairplayConfig = readFileSync(path.join(__dirname, "test/fixtures/fairplay-config.json"), "utf8");
  return {
    test: {
      // gunjin/ has its own test setup; only the worker tests run here.
      include: ["test/**/*.spec.ts"],
      // Applies the D1 migrations to the per-test local database, and clears alarms after each test.
      setupFiles: ["./test/apply-migrations.ts", "./test/clear-alarms.ts"],
      // 時間切れになってもテストの中身は止まらず、保存領域の巻き戻しとぶつかって
      // 「Failed to pop isolated storage stack frame」でファイルごと止まる。
      // 何十回も続けて呼ぶテストは、マシンが混んでいると既定の5秒を超えるので余裕を取る
      testTimeout: 20_000,
      poolOptions: {
        workers: {
          wrangler: { configPath: "./wrangler.jsonc" },
          miniflare: {
            // Tests must not depend on the real secret (>=16 chars to pass the guard).
            bindings: {
              TOKEN_SECRET: "test-secret-for-vitest-only",
              // Empty = notification skipped; keeps `npm test` from posting to
              // the real Discord channel when .dev.vars has the webhook URL.
              DISCORD_WEBHOOK_URL: "",
              // Same for the real feedback webhook.
              FEEDBACK_ORCA_WEBHOOK_URL: "",
              // Same for the real Claude API.
              ANTHROPIC_API_KEY: "",
              FAIRPLAY_CONFIG: fairplayConfig,
              TEST_MIGRATIONS: migrations,
              TEST_RECORDS_MIGRATIONS: recordsMigrations,
              TEST_BACKUP_MIGRATIONS: backupMigrations,
            },
            // Static assets are not needed for API tests.
            assets: { directory: "./test/fixtures/assets" },
            // 採点の Worker（wrangler.fairplay.jsonc）の代わり。MatchRoom から知らされた回数を uid ごとに数え、渡された設定を覚えるだけ
            workers: [
              {
                name: "web-shogi-fairplay",
                modules: true,
                compatibilityDate: "2025-10-11",
                script: `
                  import { DurableObject } from "cloudflare:workers";
                  export class FairplayScorer extends DurableObject {
                    async wake(uid, config) {
                      await this.ctx.storage.put(uid, ((await this.ctx.storage.get(uid)) ?? 0) + 1);
                      await this.ctx.storage.put("config", config);
                    }
                    async config() { return (await this.ctx.storage.get("config")) ?? null; }
                    async wakes(uid) { return (await this.ctx.storage.get(uid)) ?? 0; }
                  }
                  export default { fetch() { return new Response(null, { status: 404 }); } };
                `,
                durableObjects: { SCORER: { className: "FairplayScorer", useSQLite: true } },
              },
            ],
          },
        },
      },
    },
  };
});
