CREATE TABLE task_reviews (
    reviewer_task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    source_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    created_at_ms INTEGER NOT NULL
);

CREATE TABLE review_comments (
    id TEXT PRIMARY KEY,
    reviewer_task_id TEXT NOT NULL REFERENCES task_reviews(reviewer_task_id) ON DELETE CASCADE,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    decided_at_ms INTEGER,
    sent INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX review_comments_pending ON review_comments (reviewer_task_id, decided_at_ms);
