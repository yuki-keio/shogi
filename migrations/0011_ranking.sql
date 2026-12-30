-- SPDX-License-Identifier: GPL-3.0-only

-- ランキングに使う記録。週は月曜0時（日本時間）で区切る（rating.ts の weekNo）。
--   name        保存した時点で相手に出せた表示名。審査前の名前も入るので、公開するときは name_review の判定と照らす。
--               NULL は匿名か、まだ届いていない
--   wk_rating   その週の最初の対局の前の内部レート
--   wk_games    その週の局数。実力値が動かないCOM戦は数えない（wins + losses + draws と同じ）
--   wk_prev_at  その週より前の、最後の対局時刻
--   wk_beaten   その週にだれかと対戦で勝った相手の、対局前の実力値の合計。同じ相手とその日の3局目は2分の1、4局目は4分の1、
--               5局目からは0にして足す。100で割って四捨五入した値が週間のポイント
--   pw_beaten   1つ前の週の wk_beaten
--   strat       使った戦法。1局1文字、新しい順（strategies.ts）
ALTER TABLE player_rating ADD COLUMN name TEXT;
ALTER TABLE player_rating ADD COLUMN rank_hidden INTEGER NOT NULL DEFAULT 0;
ALTER TABLE player_rating ADD COLUMN wk INTEGER;
ALTER TABLE player_rating ADD COLUMN wk_rating INTEGER;
ALTER TABLE player_rating ADD COLUMN wk_games INTEGER NOT NULL DEFAULT 0;
ALTER TABLE player_rating ADD COLUMN wk_prev_at INTEGER;
ALTER TABLE player_rating ADD COLUMN wk_beaten INTEGER NOT NULL DEFAULT 0;
ALTER TABLE player_rating ADD COLUMN pw_beaten INTEGER NOT NULL DEFAULT 0;
ALTER TABLE player_rating ADD COLUMN strat TEXT NOT NULL DEFAULT '';

-- 順位表。enabled を 1 にするまで、どの画面にも順位を出さない
CREATE TABLE ranking_board (
  id       INTEGER PRIMARY KEY CHECK (id = 1),
  enabled  INTEGER NOT NULL DEFAULT 0,
  built_at INTEGER,
  body     TEXT
);
INSERT INTO ranking_board (id) VALUES (1);

-- 名前の報告で審査する件数の、1日の上限
ALTER TABLE name_review_config ADD COLUMN limit_report INTEGER NOT NULL DEFAULT 10;
