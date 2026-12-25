-- SPDX-License-Identifier: GPL-3.0-only

-- 表示名の審査（src/worker/name_review.ts）。uid と IP アドレスはどの表にも入れない。

-- 名前ごとの判定。全員に使う
CREATE TABLE name_review (
  name           TEXT PRIMARY KEY,   -- 小文字にそろえた名前
  sample         TEXT NOT NULL,      -- 審査に使った表記
  verdict        TEXT NOT NULL CHECK (verdict IN ('allow', 'hide')),
  confirmed      INTEGER NOT NULL,   -- 0 = 最初の判定が「隠す」で、確認がまだ
  category       TEXT,
  decided_by     TEXT NOT NULL,      -- 判定したモデル。手で決めたものは 'staff'
  prompt_version TEXT,
  created_at     INTEGER NOT NULL    -- epoch ms
) WITHOUT ROWID;

-- 直前に断られた人に「使えない」と伝えた名前の記録。判定としては使わず、90日で消す
CREATE TABLE name_review_retry (
  id             INTEGER PRIMARY KEY,
  name           TEXT NOT NULL,
  rejected       TEXT NOT NULL,      -- 判定に添えた、断られた名前（JSON の配列）
  category       TEXT,
  decided_by     TEXT NOT NULL,
  prompt_version TEXT,
  created_at     INTEGER NOT NULL
);
CREATE INDEX idx_name_review_retry_created ON name_review_retry (created_at);

-- 1日（日本時間）の件数。kind = check / match / second / error
CREATE TABLE name_review_daily (
  day  TEXT NOT NULL,
  kind TEXT NOT NULL,
  n    INTEGER NOT NULL,
  PRIMARY KEY (day, kind)
) WITHOUT ROWID;

-- 1つの接続元から審査に送った名前の件数。client は日ごとに変わる符号で、前日までの行は消す
CREATE TABLE name_review_client (
  day    TEXT NOT NULL,
  client TEXT NOT NULL,
  n      INTEGER NOT NULL,
  PRIMARY KEY (day, client)
) WITHOUT ROWID;

-- 設定。1行だけ。行が無いか enabled = 0 なら審査を止め、辞書だけで判定する
CREATE TABLE name_review_config (
  id             INTEGER PRIMARY KEY CHECK (id = 1),
  enabled        INTEGER NOT NULL,
  prompt         TEXT NOT NULL,
  retry_hint     TEXT NOT NULL,      -- 直前に断られた人の名前に添える文。{R} に断られた名前が入る
  prompt_version TEXT NOT NULL,
  limit_check    INTEGER NOT NULL,   -- 1日の上限：名前を決めたとき
  limit_match    INTEGER NOT NULL,   -- 対局に入るとき
  limit_second   INTEGER NOT NULL,   -- Opus の判定
  limit_client   INTEGER NOT NULL    -- 1つの接続元
);
