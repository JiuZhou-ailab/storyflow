-- Phone-only links must not authorize payment under the new identity rule.
DELETE FROM billing_jumeng_bindings;
-- statement
ALTER TABLE billing_jumeng_bindings DROP COLUMN phone_masked;
