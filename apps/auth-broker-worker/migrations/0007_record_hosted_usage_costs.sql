-- A receipt's upstream cost is independent of whether Storyflow charges the user.
ALTER TABLE billing_usage ADD COLUMN charge_user INTEGER NOT NULL DEFAULT 1 CHECK (charge_user IN (0, 1));
-- statement
ALTER TABLE billing_usage ADD COLUMN cost_units INTEGER CHECK (
  cost_units IS NULL OR (typeof(cost_units) = 'integer' AND cost_units BETWEEN 0 AND 9007199254740991)
);
-- statement
UPDATE billing_usage SET cost_units = (
  SELECT receipt_units FROM billing_charges WHERE usage_id = billing_usage.id
) WHERE id IN (SELECT usage_id FROM billing_charges);
