-- SPDX-License-Identifier: GPL-3.0-only

-- だれかと対戦での、ソフト指しの通報（src/worker/report.ts）。同じ対局は1人1件。約3か月で消す
CREATE TABLE fairplay_report (
    room_code    TEXT    NOT NULL,
    reporter_uid TEXT    NOT NULL,
    target_uid   TEXT    NOT NULL,
    reported_at  INTEGER NOT NULL,
    PRIMARY KEY (room_code, reporter_uid)
) WITHOUT ROWID;

-- 1人が1日に通報した件数を数えるときに引く
CREATE INDEX idx_fairplay_report_reporter ON fairplay_report (reporter_uid, reported_at);
