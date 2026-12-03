-- SPDX-License-Identifier: GPL-3.0-only

-- ソフト指しの自動制限で使う、1局×1人の値（src/worker/fairplay.ts）。online_game_record と同じ batch で足し、
-- 同じ期間（約3か月）で消す。累計と直近の局は、この表をそのつど足し合わせて出す。
CREATE TABLE fairplay_game (
    uid         TEXT    NOT NULL,
    room_code   TEXT    NOT NULL,
    ended_at    INTEGER NOT NULL,
    -- 0 = 先手 / 1 = 後手
    side        INTEGER NOT NULL,
    -- 勝ち 2 / 引き分け 1 / 負け 0
    score2      INTEGER NOT NULL,
    -- 数えた手（本人の手から、対局の1手目と画面側の値が届かなかった手を除いたもの）と、そのうち画面を離れた手
    moves       INTEGER NOT NULL,
    away_moves  INTEGER NOT NULL,
    -- 数えた手の考えた時間の合計と、画面を離れた時間の合計（ms）
    think_ms    INTEGER NOT NULL,
    away_ms     INTEGER NOT NULL,
    -- 数えた手の考えた時間（100ms未満は100ms）の自然対数の和と二乗和
    ln_sum      REAL    NOT NULL,
    ln_sq       REAL    NOT NULL,
    -- 新しい番号の最初の局（実力値の表の勝ち＋負け＋引き分けが0のときに指した局）なら 1
    fresh       INTEGER NOT NULL DEFAULT 0,
    -- 採点した局だけ: 採点の版と、13手目以降の本人の手ごとの損（カンマ区切り。採点から除いた手は空）
    sc_v        INTEGER,
    sc_loss     TEXT,
    PRIMARY KEY (uid, room_code)
);

CREATE INDEX idx_fairplay_game_uid ON fairplay_game (uid, ended_at);
CREATE INDEX idx_fairplay_game_ended ON fairplay_game (ended_at);
