-- Unknown attempts freeze only their own charge. Keep live provider writes serialized per account.
DROP INDEX billing_one_unresolved_payment;
-- statement
CREATE UNIQUE INDEX billing_one_payment_in_flight ON billing_payments(user_id) WHERE status = 'sending';
-- statement
CREATE UNIQUE INDEX billing_one_unresolved_charge_payment ON billing_payments(usage_id) WHERE status IN ('sending', 'unknown');
