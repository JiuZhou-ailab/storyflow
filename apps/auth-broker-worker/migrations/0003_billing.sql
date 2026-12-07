CREATE TABLE billing_wallets (
  subject TEXT PRIMARY KEY,
  balance_units INTEGER NOT NULL DEFAULT 0 CHECK (typeof(balance_units) = 'integer' AND balance_units BETWEEN -9007199254740991 AND 9007199254740991),
  auto_topup INTEGER NOT NULL DEFAULT 1 CHECK (auto_topup IN (0, 1)),
  auto_topup_unconfirmed INTEGER NOT NULL DEFAULT 0 CHECK (auto_topup_unconfirmed IN (0, 1))
);
-- statement
CREATE TABLE billing_jumeng_bindings (
  subject TEXT PRIMARY KEY REFERENCES billing_wallets(subject),
  user_id INTEGER NOT NULL UNIQUE CHECK (user_id > 0),
  name TEXT NOT NULL,
  phone_masked TEXT NOT NULL
);
-- statement
CREATE TABLE billing_topups (
  id TEXT PRIMARY KEY,
  subject TEXT NOT NULL REFERENCES billing_wallets(subject),
  user_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('manual_topup', 'auto_topup')),
  client_request_id TEXT,
  amount INTEGER NOT NULL CHECK (amount BETWEEN 1 AND 9007199),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'failed')),
  credited_amount INTEGER CHECK (credited_amount > 0 AND credited_amount <= amount),
  trace_id TEXT UNIQUE,
  failure_code TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  UNIQUE (subject, client_request_id)
);
-- statement
CREATE UNIQUE INDEX billing_one_pending_auto_topup ON billing_topups(subject) WHERE kind = 'auto_topup' AND status = 'pending';
-- statement
CREATE INDEX billing_pending_topups ON billing_topups(kind, created_at) WHERE status = 'pending';
-- statement
CREATE INDEX billing_reserved_topups ON billing_topups(subject) WHERE status = 'pending' AND started_at IS NOT NULL;
-- statement
CREATE TRIGGER billing_flag_unconfirmed_auto_topup AFTER UPDATE OF status ON billing_topups
WHEN NEW.kind = 'auto_topup' AND NEW.status = 'failed' AND NEW.failure_code = 'wallet_recharge_unconfirmed' BEGIN
  UPDATE billing_wallets SET auto_topup_unconfirmed = 1 WHERE subject = NEW.subject AND balance_units < 0;
END;
-- statement
CREATE TABLE billing_usage (
  id TEXT PRIMARY KEY,
  subject TEXT NOT NULL REFERENCES billing_wallets(subject),
  model TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'started' CHECK (status IN ('started', 'pending', 'settled', 'unconfirmed')),
  upstream_id TEXT UNIQUE,
  created_at INTEGER NOT NULL,
  next_attempt_at INTEGER NOT NULL,
  receipt TEXT
);
-- statement
CREATE INDEX billing_due_usage ON billing_usage(next_attempt_at) WHERE status IN ('started', 'pending');
-- statement
CREATE TABLE billing_entries (
  id INTEGER PRIMARY KEY,
  subject TEXT NOT NULL REFERENCES billing_wallets(subject),
  kind TEXT NOT NULL CHECK (kind IN ('manual_topup', 'auto_topup', 'model_usage')),
  origin_id TEXT NOT NULL,
  amount_units INTEGER NOT NULL CHECK (typeof(amount_units) = 'integer'),
  balance_after_units INTEGER NOT NULL CHECK (typeof(balance_after_units) = 'integer'),
  model TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (kind, origin_id)
);
-- statement
CREATE INDEX billing_entries_by_wallet ON billing_entries(subject, id DESC);
-- statement
CREATE TRIGGER billing_post_entry AFTER INSERT ON billing_entries FOR EACH ROW BEGIN
  UPDATE billing_wallets SET balance_units = NEW.balance_after_units,
    auto_topup_unconfirmed = CASE WHEN NEW.kind = 'manual_topup' AND NEW.balance_after_units >= 0 THEN 0 ELSE auto_topup_unconfirmed END
  WHERE subject = NEW.subject;
END;
