-- Match exact single-status predicates that SQLite cannot prove against IN(...) partial indexes,
-- and index unresolved payments by user_id for O(1) wallet status checks.
CREATE UNIQUE INDEX billing_unknown_payments_by_usage ON billing_payments(usage_id)
  WHERE status = 'unknown';
-- statement
CREATE INDEX billing_unresolved_payments_by_user ON billing_payments(user_id, status, started_at)
  WHERE status IN ('sending', 'unknown');
-- statement
CREATE INDEX billing_due_started_usage ON billing_usage(next_attempt_at)
  WHERE status = 'started';
-- statement
CREATE INDEX billing_due_pending_usage ON billing_usage(next_attempt_at, id, upstream_id)
  WHERE status = 'pending';
