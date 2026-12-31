// SPDX-License-Identifier: GPL-3.0-only

// ソフト指しの通報（だれかと対戦）。通報を記録し、通報された人の再審査を始める。
// 採点と判定は採点の Worker（src/fairplay/scorer.ts）が行う。受け口は MatchRoom.report。
// 🔴 uid は Cloudflare の外に出さない（返事にもログにも出さない）。

import { FP_RESTRICTED } from "./fairplay";
import { RECORD_KEEP_MS } from "./game_record";
import { jstDateKey } from "./rating";

/** 1人が1日（日本時間）に通報できる件数 */
export const REPORT_DAILY_LIMIT = 5;

/**
 * 通報を1件残す。false は1日の上限。
 * 同じ対局への2回目は、件数を増やさずに true を返す（上限に達した後の送り直しでも断らない）
 */
export async function recordReport(
  records: D1Database,
  report: { roomCode: string; reporterUid: string; targetUid: string; nowMs: number },
): Promise<boolean> {
  const { roomCode, reporterUid, targetUid, nowMs } = report;
  const today = Date.parse(`${jstDateKey(nowMs)}T00:00:00+09:00`);
  const [, kept] = await records.batch([
    records
      .prepare(
        `INSERT OR IGNORE INTO fairplay_report (room_code, reporter_uid, target_uid, reported_at)
         SELECT ?1, ?2, ?3, ?4
          WHERE (SELECT COUNT(*) FROM fairplay_report WHERE reporter_uid = ?2 AND reported_at >= ?5) < ?6`,
      )
      .bind(roomCode, reporterUid, targetUid, nowMs, today, REPORT_DAILY_LIMIT),
    records.prepare("SELECT 1 FROM fairplay_report WHERE room_code = ?1 AND reporter_uid = ?2").bind(roomCode, reporterUid),
  ]);
  return kept.results.length > 0;
}

/**
 * 通報された人の再審査を始める。制限中・調査中・前回の再審査から gap 局たっていない人は変えない。
 * 何度呼んでも結果は同じ
 */
export async function startReview(db: D1Database, uid: string, gap: number, nowMs: number): Promise<void> {
  await db
    .prepare(
      `UPDATE player_rating SET rp_at = ?1
        WHERE uid = ?2 AND rp_at IS NULL AND fp_state <> ?3
          AND (rp_games IS NULL OR wins + losses + draws >= rp_games + ?4)`,
    )
    .bind(nowMs, uid, FP_RESTRICTED, gap)
    .run();
}

/** 対局記録と同じ期間を過ぎた通報を消す */
export async function pruneReports(records: D1Database, nowMs: number): Promise<void> {
  await records.prepare("DELETE FROM fairplay_report WHERE reported_at < ?1").bind(nowMs - RECORD_KEEP_MS).run();
}
