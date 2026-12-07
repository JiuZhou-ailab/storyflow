CREATE INDEX billing_wallet_payments_by_time ON billing_payments(subject, started_at DESC, id DESC)
  WHERE status IN ('confirmed', 'unknown');
-- statement
CREATE INDEX billing_wallet_usage_by_time ON billing_usage(subject, created_at DESC, id DESC)
  WHERE status = 'settled' AND cost_units IS NOT NULL;
