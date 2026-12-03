-- SPDX-License-Identifier: GPL-3.0-only

-- ソフト指しの自動制限の状態（src/worker/fairplay.ts）。並ぶときに実力値と同じ1回の読み取りで読む。
--   fp_state      0 = なし / 1 = 候補（採点中）/ 2 = 判定済み・制限しない / 3 = 制限中
--   fp_lines      候補の線のうち、まだ決まっていないもの（カンマ区切り）
--   fp_at         候補になった時刻（epoch ms）
--   fp_judged_at  判定した時刻（epoch ms）
--   fp_detail     線ごとの判定の値（JSON）
ALTER TABLE player_rating ADD COLUMN fp_state INTEGER NOT NULL DEFAULT 0;
ALTER TABLE player_rating ADD COLUMN fp_lines TEXT;
ALTER TABLE player_rating ADD COLUMN fp_at INTEGER;
ALTER TABLE player_rating ADD COLUMN fp_judged_at INTEGER;
ALTER TABLE player_rating ADD COLUMN fp_detail TEXT;
