-- SPDX-License-Identifier: GPL-3.0-only

-- ソフト指しを通報された人の再審査（src/worker/report.ts が始め、src/fairplay/scorer.ts が終える）。
--   rp_at     調査中なら、始めた時刻（epoch ms）。終わったら NULL
--   rp_games  前回の再審査が終わった時点の、勝ち＋負け＋引き分け。NULL は一度も終えていない
ALTER TABLE player_rating ADD COLUMN rp_at INTEGER;
ALTER TABLE player_rating ADD COLUMN rp_games INTEGER;
