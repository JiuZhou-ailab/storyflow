-- Never collect under the new rules for usage admitted under the old wallet rules.
UPDATE billing_usage SET status = 'unconfirmed' WHERE status IN ('started', 'pending');
-- statement
DROP TRIGGER billing_flag_unconfirmed_auto_topup;
-- statement
DROP TRIGGER billing_post_entry;
-- statement
ALTER TABLE billing_wallets DROP COLUMN auto_topup_unconfirmed;
-- statement
ALTER TABLE billing_wallets DROP COLUMN auto_topup;
-- statement
CREATE TRIGGER billing_post_entry AFTER INSERT ON billing_entries FOR EACH ROW BEGIN
  UPDATE billing_wallets SET balance_units = NEW.balance_after_units WHERE subject = NEW.subject;
END;
-- statement
CREATE TABLE billing_charges (
  usage_id TEXT PRIMARY KEY REFERENCES billing_usage(id),
  subject TEXT NOT NULL REFERENCES billing_wallets(subject),
  currency TEXT NOT NULL DEFAULT 'JM_POINT' CHECK (currency = 'JM_POINT'),
  receipt_units INTEGER NOT NULL CHECK (receipt_units BETWEEN 1 AND 9007199254740991),
  due_points INTEGER NOT NULL CHECK (due_points = (receipt_units + 999999999) / 1000000000),
  paid_points INTEGER NOT NULL DEFAULT 0 CHECK (paid_points BETWEEN 0 AND due_points),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'debt', 'settled'))
);
-- statement
CREATE INDEX billing_debt_by_subject ON billing_charges(subject) WHERE status = 'debt';
-- statement
CREATE INDEX billing_pending_charges ON billing_charges(subject) WHERE status = 'pending';
-- statement
CREATE TABLE billing_payments (
  id INTEGER PRIMARY KEY,
  request_id TEXT NOT NULL UNIQUE,
  usage_id TEXT NOT NULL REFERENCES billing_charges(usage_id),
  subject TEXT NOT NULL REFERENCES billing_wallets(subject),
  user_id INTEGER NOT NULL CHECK (user_id > 0),
  channel TEXT NOT NULL DEFAULT 'jumeng' CHECK (channel = 'jumeng'),
  kind TEXT NOT NULL CHECK (kind IN ('model_usage', 'debt_collection')),
  requested_points INTEGER NOT NULL CHECK (requested_points > 0),
  status TEXT NOT NULL DEFAULT 'sending' CHECK (status IN ('sending', 'unknown', 'confirmed', 'not_applied')),
  confirmed_points INTEGER CHECK (confirmed_points BETWEEN 1 AND requested_points),
  provider_balance INTEGER CHECK (provider_balance >= 0),
  trace_id TEXT UNIQUE,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  reconciliation_note TEXT,
  CHECK ((status = 'confirmed') = (confirmed_points IS NOT NULL)),
  CHECK ((status = 'sending') = (finished_at IS NULL))
);
-- statement
CREATE INDEX billing_balance_snapshots ON billing_payments(subject, user_id, id DESC) WHERE status = 'confirmed' AND provider_balance IS NOT NULL;
-- statement
CREATE UNIQUE INDEX billing_one_unresolved_payment ON billing_payments(user_id) WHERE status IN ('sending', 'unknown');
-- statement
CREATE INDEX billing_visible_payments ON billing_payments(subject, id DESC) WHERE status IN ('confirmed', 'unknown');
-- statement
CREATE INDEX billing_sending_payments ON billing_payments(started_at) WHERE status = 'sending';
-- statement
CREATE TRIGGER billing_post_direct_payment AFTER UPDATE OF status ON billing_payments
WHEN OLD.status IN ('sending', 'unknown') AND NEW.status IN ('confirmed', 'not_applied') BEGIN
  UPDATE billing_charges SET paid_points = paid_points + COALESCE(NEW.confirmed_points, 0),
    status = CASE WHEN paid_points + COALESCE(NEW.confirmed_points, 0) = due_points THEN 'settled' ELSE 'debt' END
  WHERE usage_id = NEW.usage_id;
END;
