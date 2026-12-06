-- SPDX-License-Identifier: GPL-3.0-only

-- 意見を送った端末の匿名ID（meta.reporter と同じ8桁）。同じ人の前の投稿と判定を引くために列に出す。
-- NULL は ID が付いていない投稿（ID を付ける前のもの・形の合わないもの）。
ALTER TABLE feedback ADD COLUMN reporter TEXT;

UPDATE feedback
   SET reporter = json_extract(CASE WHEN json_valid(meta) THEN meta END, '$.reporter')
 WHERE meta IS NOT NULL;

UPDATE feedback
   SET reporter = NULL
 WHERE reporter IS NOT NULL AND (length(reporter) <> 8 OR reporter GLOB '*[^0-9a-f]*');

CREATE INDEX idx_feedback_reporter ON feedback (reporter, id);
