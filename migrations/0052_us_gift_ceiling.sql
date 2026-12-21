-- Raises the database ceiling for one U.S. gift from $5,000.00 to Stripe's own
-- maximum for a USD charge ($999,999.99). The limit donors see is MAX_AMOUNT_CENTS in
-- src/worker/services/stripeDonations.ts, so changing it again needs no migration.
--
-- SQLite cannot edit a CHECK in place, so each table that carries the old ceiling is
-- rebuilt. D1 does not keep PRAGMA defer_foreign_keys for the whole script (see 0014),
-- so nothing here relies on it: every row is copied aside, tables are dropped children
-- first, and recreated and refilled parents first. No statement ever leaves a reference
-- without its parent. stripe_acknowledgment_deliveries keeps its shape and is rebuilt
-- only because it references stripe_gifts.
--
-- Indexes and triggers are recreated verbatim after the rows return, so copying rows
-- does not count as a change to them.

CREATE TABLE stripe_acknowledgment_deliveries_pre0052 AS SELECT * FROM stripe_acknowledgment_deliveries ORDER BY rowid;
CREATE TABLE stripe_invoice_settlements_pre0052 AS SELECT * FROM stripe_invoice_settlements ORDER BY rowid;
CREATE TABLE stripe_gifts_pre0052 AS SELECT * FROM stripe_gifts ORDER BY rowid;
CREATE TABLE stripe_checkout_sessions_pre0052 AS SELECT * FROM stripe_checkout_sessions ORDER BY rowid;
CREATE TABLE stripe_webhook_events_pre0052 AS SELECT * FROM stripe_webhook_events ORDER BY rowid;

DROP TABLE stripe_acknowledgment_deliveries;
DROP TABLE stripe_invoice_settlements;
DROP TABLE stripe_gifts;
DROP TABLE stripe_checkout_sessions;
DROP TABLE stripe_webhook_events;

CREATE TABLE stripe_webhook_events (
  id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  livemode INTEGER NOT NULL CHECK (livemode IN (0, 1)),
  status TEXT NOT NULL CHECK (status IN ('PROCESSING', 'PROCESSED', 'FAILED')),
  attempt_count INTEGER NOT NULL DEFAULT 1 CHECK (attempt_count >= 1),
  processing_claim_id TEXT NOT NULL,
  failure_code TEXT,
  received_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  processed_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  verified_secret_slot TEXT
    CHECK (verified_secret_slot IS NULL OR verified_secret_slot IN ('ACTIVE', 'NEXT')),
  verified_secret_generation TEXT
    CHECK (verified_secret_generation IS NULL OR length(verified_secret_generation) = 64),
  stripe_payment_intent_id TEXT
  CHECK (stripe_payment_intent_id IS NULL OR stripe_payment_intent_id GLOB 'pi_*'),
  payment_method_type TEXT
  CHECK (payment_method_type IS NULL OR (
    length(payment_method_type) BETWEEN 1 AND 64
    AND payment_method_type NOT GLOB '*[^a-z0-9_]*'
  )),
  payment_method_wallet TEXT
  CHECK (payment_method_wallet IS NULL OR (
    length(payment_method_wallet) BETWEEN 1 AND 64
    AND payment_method_wallet NOT GLOB '*[^a-z0-9_]*'
  )),
  payment_method_charge_id TEXT
  CHECK (payment_method_charge_id IS NULL OR payment_method_charge_id GLOB 'ch_*'),
  payment_method_amount_cents INTEGER
  CHECK (
    payment_method_amount_cents IS NULL
    OR payment_method_amount_cents BETWEEN 100 AND 99999999
  ));

INSERT INTO stripe_webhook_events (
  id, event_type, livemode, status, attempt_count, processing_claim_id, failure_code,
  received_at, processed_at, updated_at, verified_secret_slot, verified_secret_generation,
  stripe_payment_intent_id, payment_method_type, payment_method_wallet,
  payment_method_charge_id, payment_method_amount_cents
)
SELECT
  id, event_type, livemode, status, attempt_count, processing_claim_id, failure_code,
  received_at, processed_at, updated_at, verified_secret_slot, verified_secret_generation,
  stripe_payment_intent_id, payment_method_type, payment_method_wallet,
  payment_method_charge_id, payment_method_amount_cents
FROM stripe_webhook_events_pre0052 ORDER BY rowid;

CREATE TABLE stripe_checkout_sessions (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL UNIQUE,
  request_fingerprint TEXT NOT NULL,
  stripe_session_id TEXT UNIQUE,
  frequency TEXT NOT NULL CHECK (frequency IN ('ONCE', 'MONTHLY')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents BETWEEN 100 AND 99999999),
  currency TEXT NOT NULL DEFAULT 'usd' CHECK (currency = 'usd'),
  livemode INTEGER NOT NULL CHECK (livemode IN (0, 1)),
  status TEXT NOT NULL CHECK (status IN ('CREATING', 'OPEN', 'COMPLETE', 'EXPIRED', 'FAILED')),
  creation_attempt_count INTEGER NOT NULL DEFAULT 1
    CHECK (creation_attempt_count BETWEEN 1 AND 3),
  payment_status TEXT NOT NULL DEFAULT 'UNPAID'
    CHECK (payment_status IN ('UNPAID', 'PAID', 'NO_PAYMENT_REQUIRED')),
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  subscription_status TEXT
    CHECK (subscription_status IS NULL OR subscription_status IN ('ACTIVE', 'PAST_DUE', 'CANCELED')),
  stripe_payment_intent_id TEXT,
  donor_name TEXT,
  donor_email TEXT,
  rate_limit_claim_id TEXT,
  error_code TEXT,
  expires_at TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  gift_type TEXT NOT NULL DEFAULT 'UNSPECIFIED'
  CHECK (gift_type IN ('TITHE', 'OFFERING', 'UNSPECIFIED')),
  checkout_event_created INTEGER NOT NULL DEFAULT 0
  CHECK (checkout_event_created >= 0),
  checkout_event_rank INTEGER NOT NULL DEFAULT 0
  CHECK (checkout_event_rank BETWEEN 0 AND 4),
  checkout_event_id TEXT,
  subscription_event_created INTEGER NOT NULL DEFAULT 0
  CHECK (subscription_event_created >= 0),
  subscription_event_rank INTEGER NOT NULL DEFAULT 0
  CHECK (subscription_event_rank BETWEEN 0 AND 3),
  subscription_event_id TEXT,
  creation_outcome_class TEXT
    CHECK (creation_outcome_class IS NULL OR creation_outcome_class IN ('DEFINITE_FAILURE', 'AMBIGUOUS')),
  idempotency_generation INTEGER NOT NULL DEFAULT 1
    CHECK (idempotency_generation >= 1),
  donor_phone TEXT
  CHECK (donor_phone IS NULL OR length(donor_phone) BETWEEN 7 AND 40),
  donor_address_json TEXT
  CHECK (
    donor_address_json IS NULL
    OR (length(donor_address_json) <= 1000 AND json_valid(donor_address_json))
  ),
  payment_method_type TEXT
  CHECK (payment_method_type IS NULL OR (
    length(payment_method_type) BETWEEN 1 AND 64
    AND payment_method_type NOT GLOB '*[^a-z0-9_]*'
  )),
  payment_method_wallet TEXT
  CHECK (payment_method_wallet IS NULL OR (
    length(payment_method_wallet) BETWEEN 1 AND 64
    AND payment_method_wallet NOT GLOB '*[^a-z0-9_]*'
  )),
  payment_method_charge_id TEXT
  CHECK (payment_method_charge_id IS NULL OR payment_method_charge_id GLOB 'ch_*'),
  payment_method_event_id TEXT
  CHECK (payment_method_event_id IS NULL OR payment_method_event_id GLOB 'evt_*'),
  portal_capability_hash TEXT
  CHECK (
    portal_capability_hash IS NULL
    OR (
      length(portal_capability_hash) = 64
      AND portal_capability_hash = lower(portal_capability_hash)
      AND portal_capability_hash NOT GLOB '*[^0-9a-f]*'
    )
  ),
  portal_capability_expires_at TEXT,
  portal_capability_revoked_at TEXT,
  provider_creation_claim_id TEXT,
  adopted_at TEXT,
  adoption_intro_delivery_id TEXT,
  gift_purpose TEXT);

INSERT INTO stripe_checkout_sessions (
  id, request_id, request_fingerprint, stripe_session_id, frequency, amount_cents, currency,
  livemode, status, creation_attempt_count, payment_status, stripe_customer_id,
  stripe_subscription_id, subscription_status, stripe_payment_intent_id, donor_name,
  donor_email, rate_limit_claim_id, error_code, expires_at, completed_at, created_at,
  updated_at, gift_type, checkout_event_created, checkout_event_rank, checkout_event_id,
  subscription_event_created, subscription_event_rank, subscription_event_id,
  creation_outcome_class, idempotency_generation, donor_phone, donor_address_json,
  payment_method_type, payment_method_wallet, payment_method_charge_id, payment_method_event_id,
  portal_capability_hash, portal_capability_expires_at, portal_capability_revoked_at,
  provider_creation_claim_id, adopted_at, adoption_intro_delivery_id, gift_purpose
)
SELECT
  id, request_id, request_fingerprint, stripe_session_id, frequency, amount_cents, currency,
  livemode, status, creation_attempt_count, payment_status, stripe_customer_id,
  stripe_subscription_id, subscription_status, stripe_payment_intent_id, donor_name,
  donor_email, rate_limit_claim_id, error_code, expires_at, completed_at, created_at,
  updated_at, gift_type, checkout_event_created, checkout_event_rank, checkout_event_id,
  subscription_event_created, subscription_event_rank, subscription_event_id,
  creation_outcome_class, idempotency_generation, donor_phone, donor_address_json,
  payment_method_type, payment_method_wallet, payment_method_charge_id, payment_method_event_id,
  portal_capability_hash, portal_capability_expires_at, portal_capability_revoked_at,
  provider_creation_claim_id, adopted_at, adoption_intro_delivery_id, gift_purpose
FROM stripe_checkout_sessions_pre0052 ORDER BY rowid;

CREATE TABLE stripe_gifts (
  id TEXT PRIMARY KEY,
  source_type TEXT NOT NULL CHECK (source_type IN ('PAYMENT_INTENT', 'INVOICE')),
  source_id TEXT NOT NULL UNIQUE,
  checkout_id TEXT REFERENCES stripe_checkout_sessions(id),
  stripe_payment_intent_id TEXT,
  stripe_invoice_id TEXT,
  stripe_subscription_id TEXT,
  frequency TEXT NOT NULL CHECK (frequency IN ('ONCE', 'MONTHLY')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents BETWEEN 100 AND 99999999),
  currency TEXT NOT NULL DEFAULT 'usd' CHECK (currency = 'usd'),
  donor_name TEXT,
  donor_email TEXT,
  settled_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PAID', 'PARTIALLY_REFUNDED', 'REFUNDED')),
  refunded_amount_cents INTEGER NOT NULL DEFAULT 0
    CHECK (refunded_amount_cents >= 0 AND refunded_amount_cents <= amount_cents),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  gift_type TEXT NOT NULL DEFAULT 'UNSPECIFIED'
  CHECK (gift_type IN ('TITHE', 'OFFERING', 'UNSPECIFIED')),
  donor_phone TEXT
  CHECK (donor_phone IS NULL OR length(donor_phone) BETWEEN 7 AND 40),
  donor_address_json TEXT
  CHECK (
    donor_address_json IS NULL
    OR (length(donor_address_json) <= 1000 AND json_valid(donor_address_json))
  ),
  payment_method_type TEXT
  CHECK (payment_method_type IS NULL OR (
    length(payment_method_type) BETWEEN 1 AND 64
    AND payment_method_type NOT GLOB '*[^a-z0-9_]*'
  )),
  payment_method_wallet TEXT
  CHECK (payment_method_wallet IS NULL OR (
    length(payment_method_wallet) BETWEEN 1 AND 64
    AND payment_method_wallet NOT GLOB '*[^a-z0-9_]*'
  )),
  payment_method_charge_id TEXT
  CHECK (payment_method_charge_id IS NULL OR payment_method_charge_id GLOB 'ch_*'),
  payment_method_event_id TEXT
  CHECK (payment_method_event_id IS NULL OR payment_method_event_id GLOB 'evt_*'),
  acknowledgment_suppressed INTEGER NOT NULL DEFAULT 0
  CHECK (acknowledgment_suppressed IN (0, 1)),
  CHECK (
    (source_type = 'PAYMENT_INTENT' AND stripe_payment_intent_id = source_id AND stripe_invoice_id IS NULL)
    OR
    (source_type = 'INVOICE' AND stripe_invoice_id = source_id AND stripe_subscription_id IS NOT NULL)
  )
);

INSERT INTO stripe_gifts (
  id, source_type, source_id, checkout_id, stripe_payment_intent_id, stripe_invoice_id,
  stripe_subscription_id, frequency, amount_cents, currency, donor_name, donor_email,
  settled_at, status, refunded_amount_cents, created_at, updated_at, gift_type, donor_phone,
  donor_address_json, payment_method_type, payment_method_wallet, payment_method_charge_id,
  payment_method_event_id, acknowledgment_suppressed
)
SELECT
  id, source_type, source_id, checkout_id, stripe_payment_intent_id, stripe_invoice_id,
  stripe_subscription_id, frequency, amount_cents, currency, donor_name, donor_email,
  settled_at, status, refunded_amount_cents, created_at, updated_at, gift_type, donor_phone,
  donor_address_json, payment_method_type, payment_method_wallet, payment_method_charge_id,
  payment_method_event_id, acknowledgment_suppressed
FROM stripe_gifts_pre0052 ORDER BY rowid;

CREATE TABLE stripe_invoice_settlements (
  invoice_id TEXT PRIMARY KEY,
  checkout_id TEXT REFERENCES stripe_checkout_sessions(id),
  subscription_id TEXT,
  amount_cents INTEGER CHECK (amount_cents IS NULL OR amount_cents BETWEEN 100 AND 99999999),
  currency TEXT CHECK (currency IS NULL OR currency = 'usd'),
  donor_name TEXT,
  donor_email TEXT,
  settled_at TEXT,
  invoice_livemode INTEGER CHECK (invoice_livemode IS NULL OR invoice_livemode IN (0, 1)),
  invoice_event_id TEXT UNIQUE,
  invoice_payment_id TEXT UNIQUE,
  payment_intent_id TEXT UNIQUE,
  payment_amount_cents INTEGER CHECK (
    payment_amount_cents IS NULL OR payment_amount_cents BETWEEN 100 AND 99999999
  ),
  payment_currency TEXT CHECK (payment_currency IS NULL OR payment_currency = 'usd'),
  payment_livemode INTEGER CHECK (payment_livemode IS NULL OR payment_livemode IN (0, 1)),
  payment_event_id TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'RECORDED', 'REVIEW')),
  gift_id TEXT UNIQUE REFERENCES stripe_gifts(id),
  failure_code TEXT,
  recorded_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  donor_phone TEXT
  CHECK (donor_phone IS NULL OR length(donor_phone) BETWEEN 7 AND 40),
  donor_address_json TEXT
  CHECK (
    donor_address_json IS NULL
    OR (length(donor_address_json) <= 1000 AND json_valid(donor_address_json))
  ),
  payment_method_type TEXT
  CHECK (payment_method_type IS NULL OR (
    length(payment_method_type) BETWEEN 1 AND 64
    AND payment_method_type NOT GLOB '*[^a-z0-9_]*'
  )),
  payment_method_wallet TEXT
  CHECK (payment_method_wallet IS NULL OR (
    length(payment_method_wallet) BETWEEN 1 AND 64
    AND payment_method_wallet NOT GLOB '*[^a-z0-9_]*'
  )),
  payment_method_charge_id TEXT
  CHECK (payment_method_charge_id IS NULL OR payment_method_charge_id GLOB 'ch_*'),
  payment_method_event_id TEXT
  CHECK (payment_method_event_id IS NULL OR payment_method_event_id GLOB 'evt_*'),
  payment_method_payment_intent_id TEXT
  CHECK (
    payment_method_payment_intent_id IS NULL
    OR payment_method_payment_intent_id GLOB 'pi_*'
  ),
  payment_method_amount_cents INTEGER
  CHECK (
    payment_method_amount_cents IS NULL
    OR payment_method_amount_cents BETWEEN 100 AND 99999999
  ),
  payment_method_livemode INTEGER
  CHECK (payment_method_livemode IS NULL OR payment_method_livemode IN (0, 1)),
  CHECK (
    (invoice_payment_id IS NULL AND payment_intent_id IS NULL
      AND payment_amount_cents IS NULL AND payment_currency IS NULL
      AND payment_livemode IS NULL AND payment_event_id IS NULL)
    OR
    (invoice_payment_id IS NOT NULL AND payment_intent_id IS NOT NULL
      AND payment_amount_cents IS NOT NULL AND payment_currency IS NOT NULL
      AND payment_livemode IS NOT NULL AND payment_event_id IS NOT NULL)
  ),
  CHECK (
    (status = 'RECORDED' AND gift_id IS NOT NULL AND recorded_at IS NOT NULL AND failure_code IS NULL)
    OR status <> 'RECORDED'
  ),
  CHECK ((status = 'REVIEW' AND failure_code IS NOT NULL) OR status <> 'REVIEW')
);

INSERT INTO stripe_invoice_settlements (
  invoice_id, checkout_id, subscription_id, amount_cents, currency, donor_name, donor_email,
  settled_at, invoice_livemode, invoice_event_id, invoice_payment_id, payment_intent_id,
  payment_amount_cents, payment_currency, payment_livemode, payment_event_id, status, gift_id,
  failure_code, recorded_at, created_at, updated_at, donor_phone, donor_address_json,
  payment_method_type, payment_method_wallet, payment_method_charge_id, payment_method_event_id,
  payment_method_payment_intent_id, payment_method_amount_cents, payment_method_livemode
)
SELECT
  invoice_id, checkout_id, subscription_id, amount_cents, currency, donor_name, donor_email,
  settled_at, invoice_livemode, invoice_event_id, invoice_payment_id, payment_intent_id,
  payment_amount_cents, payment_currency, payment_livemode, payment_event_id, status, gift_id,
  failure_code, recorded_at, created_at, updated_at, donor_phone, donor_address_json,
  payment_method_type, payment_method_wallet, payment_method_charge_id, payment_method_event_id,
  payment_method_payment_intent_id, payment_method_amount_cents, payment_method_livemode
FROM stripe_invoice_settlements_pre0052 ORDER BY rowid;

CREATE TABLE stripe_acknowledgment_deliveries (
  id TEXT PRIMARY KEY,
  gift_id TEXT NOT NULL REFERENCES stripe_gifts(id),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  kind TEXT NOT NULL CHECK (kind IN ('ORIGINAL', 'PARTIAL_REFUND', 'FULL_REFUND')),
  supersedes_delivery_id TEXT REFERENCES stripe_acknowledgment_deliveries(id),
  evidence_refunded_amount_cents INTEGER NOT NULL CHECK (evidence_refunded_amount_cents >= 0),
  snapshot_hash TEXT CHECK (snapshot_hash IS NULL OR length(snapshot_hash) = 64),
  snapshot_json TEXT CHECK (snapshot_json IS NULL OR json_valid(snapshot_json)),
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'PROCESSING', 'SENT', 'FAILED', 'REVIEW')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  processing_claim_id TEXT,
  dispatch_started_at TEXT,
  provider_id_hash TEXT,
  failure_code TEXT,
  retry_safe INTEGER NOT NULL DEFAULT 0 CHECK (retry_safe IN (0, 1)),
  last_attempt_at TEXT,
  next_attempt_at TEXT,
  sent_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (gift_id, revision),
  UNIQUE (gift_id, evidence_refunded_amount_cents),
  CHECK (supersedes_delivery_id IS NULL OR supersedes_delivery_id <> id),
  CHECK ((kind = 'ORIGINAL' AND evidence_refunded_amount_cents = 0)
      OR (kind <> 'ORIGINAL' AND evidence_refunded_amount_cents > 0)),
  CHECK ((snapshot_hash IS NULL AND snapshot_json IS NULL)
      OR (snapshot_hash IS NOT NULL AND snapshot_json IS NOT NULL)),
  CHECK ((status = 'PROCESSING' AND processing_claim_id IS NOT NULL)
      OR (status <> 'PROCESSING' AND processing_claim_id IS NULL)),
  CHECK ((status = 'SENT' AND sent_at IS NOT NULL AND dispatch_started_at IS NOT NULL)
      OR status <> 'SENT'),
  CHECK ((status IN ('FAILED', 'REVIEW') AND failure_code IS NOT NULL)
      OR status NOT IN ('FAILED', 'REVIEW')),
  CHECK (retry_safe = 0 OR status = 'FAILED')
);

INSERT INTO stripe_acknowledgment_deliveries (
  id, gift_id, revision, kind, supersedes_delivery_id, evidence_refunded_amount_cents,
  snapshot_hash, snapshot_json, status, attempt_count, processing_claim_id, dispatch_started_at,
  provider_id_hash, failure_code, retry_safe, last_attempt_at, next_attempt_at, sent_at,
  created_at, updated_at
)
SELECT
  id, gift_id, revision, kind, supersedes_delivery_id, evidence_refunded_amount_cents,
  snapshot_hash, snapshot_json, status, attempt_count, processing_claim_id, dispatch_started_at,
  provider_id_hash, failure_code, retry_safe, last_attempt_at, next_attempt_at, sent_at,
  created_at, updated_at
FROM stripe_acknowledgment_deliveries_pre0052 ORDER BY rowid;

DROP TABLE stripe_acknowledgment_deliveries_pre0052;
DROP TABLE stripe_invoice_settlements_pre0052;
DROP TABLE stripe_gifts_pre0052;
DROP TABLE stripe_checkout_sessions_pre0052;
DROP TABLE stripe_webhook_events_pre0052;

CREATE INDEX idx_stripe_webhook_events_status
  ON stripe_webhook_events(status, updated_at);
CREATE INDEX idx_stripe_webhook_events_secret_verification
  ON stripe_webhook_events (
    status, livemode, verified_secret_slot, verified_secret_generation, received_at DESC
  );
CREATE UNIQUE INDEX idx_stripe_webhook_charge_payment_intent
  ON stripe_webhook_events(stripe_payment_intent_id)
  WHERE event_type = 'charge.succeeded'
    AND stripe_payment_intent_id IS NOT NULL;

CREATE TRIGGER stripe_webhook_retention_material_insert
AFTER INSERT ON stripe_webhook_events
BEGIN
  UPDATE stripe_retention_material_state SET mutation_epoch = mutation_epoch + 1 WHERE singleton = 1;
END;

CREATE TRIGGER stripe_webhook_retention_material_update
AFTER UPDATE ON stripe_webhook_events
BEGIN
  UPDATE stripe_retention_material_state SET mutation_epoch = mutation_epoch + 1 WHERE singleton = 1;
END;

CREATE TRIGGER stripe_webhook_retention_material_delete
AFTER DELETE ON stripe_webhook_events
BEGIN
  UPDATE stripe_retention_material_state SET mutation_epoch = mutation_epoch + 1 WHERE singleton = 1;
END;

CREATE TRIGGER stripe_webhook_retention_generation_insert
AFTER INSERT ON stripe_webhook_events
BEGIN
  INSERT OR IGNORE INTO stripe_retention_generations (table_name, row_id)
  VALUES ('stripe_webhook_events', NEW.id);
END;

CREATE TRIGGER stripe_webhook_retention_generation_delete
AFTER DELETE ON stripe_webhook_events
BEGIN
  DELETE FROM stripe_retention_generations
   WHERE table_name = 'stripe_webhook_events' AND row_id = OLD.id;
END;

CREATE TRIGGER stripe_webhook_retention_generation_update
AFTER UPDATE OF id ON stripe_webhook_events
WHEN NEW.id IS NOT OLD.id
BEGIN
  DELETE FROM stripe_retention_generations
   WHERE table_name = 'stripe_webhook_events' AND row_id = OLD.id;
  INSERT INTO stripe_retention_generations (table_name, row_id)
  VALUES ('stripe_webhook_events', NEW.id);
END;

CREATE TRIGGER stripe_webhook_payment_method_immutable
BEFORE UPDATE OF stripe_payment_intent_id, payment_method_type,
  payment_method_wallet, payment_method_charge_id, payment_method_amount_cents
ON stripe_webhook_events
WHEN OLD.payment_method_type IS NOT NULL
 AND (
   NEW.stripe_payment_intent_id IS NOT OLD.stripe_payment_intent_id
   OR NEW.payment_method_type IS NOT OLD.payment_method_type
   OR NEW.payment_method_wallet IS NOT OLD.payment_method_wallet
   OR NEW.payment_method_charge_id IS NOT OLD.payment_method_charge_id
   OR NEW.payment_method_amount_cents IS NOT OLD.payment_method_amount_cents
 )
BEGIN
  SELECT RAISE(ABORT, 'stripe_payment_method_immutable');
END;

CREATE INDEX idx_stripe_checkout_sessions_status
  ON stripe_checkout_sessions(status, updated_at);
CREATE INDEX idx_stripe_checkout_sessions_customer
  ON stripe_checkout_sessions(stripe_customer_id)
  WHERE stripe_customer_id IS NOT NULL;
CREATE INDEX idx_stripe_checkout_sessions_subscription
  ON stripe_checkout_sessions(stripe_subscription_id)
  WHERE stripe_subscription_id IS NOT NULL;
CREATE INDEX idx_stripe_checkout_provider_creation_claim
  ON stripe_checkout_sessions(provider_creation_claim_id)
  WHERE provider_creation_claim_id IS NOT NULL;
CREATE INDEX idx_stripe_checkout_legacy_created
  ON stripe_checkout_sessions(created_at)
  WHERE provider_creation_claim_id IS NULL;

CREATE TRIGGER stripe_checkout_sessions_require_gift_type
BEFORE INSERT ON stripe_checkout_sessions
WHEN NEW.gift_type = 'UNSPECIFIED'
BEGIN
  SELECT RAISE(ABORT, 'gift_type_required');
END;

CREATE TRIGGER stripe_checkout_retention_material_insert
AFTER INSERT ON stripe_checkout_sessions
BEGIN
  UPDATE stripe_retention_material_state SET mutation_epoch = mutation_epoch + 1 WHERE singleton = 1;
END;

CREATE TRIGGER stripe_checkout_retention_material_update
AFTER UPDATE ON stripe_checkout_sessions
BEGIN
  UPDATE stripe_retention_material_state SET mutation_epoch = mutation_epoch + 1 WHERE singleton = 1;
END;

CREATE TRIGGER stripe_checkout_retention_material_delete
AFTER DELETE ON stripe_checkout_sessions
BEGIN
  UPDATE stripe_retention_material_state SET mutation_epoch = mutation_epoch + 1 WHERE singleton = 1;
END;

CREATE TRIGGER stripe_checkout_retention_generation_insert
AFTER INSERT ON stripe_checkout_sessions
BEGIN
  INSERT OR IGNORE INTO stripe_retention_generations (table_name, row_id)
  VALUES ('stripe_checkout_sessions', NEW.id);
END;

CREATE TRIGGER stripe_checkout_retention_generation_delete
AFTER DELETE ON stripe_checkout_sessions
BEGIN
  DELETE FROM stripe_retention_generations
   WHERE table_name = 'stripe_checkout_sessions' AND row_id = OLD.id;
END;

CREATE TRIGGER stripe_checkout_retention_generation_update
AFTER UPDATE OF id ON stripe_checkout_sessions
WHEN NEW.id IS NOT OLD.id
BEGIN
  DELETE FROM stripe_retention_generations
   WHERE table_name = 'stripe_checkout_sessions' AND row_id = OLD.id;
  INSERT INTO stripe_retention_generations (table_name, row_id)
  VALUES ('stripe_checkout_sessions', NEW.id);
END;

CREATE TRIGGER stripe_checkout_sessions_prevent_gift_type_downgrade
BEFORE UPDATE OF gift_type ON stripe_checkout_sessions
WHEN OLD.gift_type IN ('TITHE', 'OFFERING')
 AND NEW.gift_type = 'UNSPECIFIED'
BEGIN
  SELECT RAISE(ABORT, 'stripe_gift_type_downgrade');
END;

CREATE TRIGGER stripe_checkout_payment_method_immutable
BEFORE UPDATE OF payment_method_type, payment_method_wallet,
  payment_method_charge_id, payment_method_event_id
ON stripe_checkout_sessions
WHEN OLD.payment_method_type IS NOT NULL
 AND OLD.payment_method_type <> 'legacy_stripe'
 AND (
   NEW.payment_method_type IS NOT OLD.payment_method_type
   OR NEW.payment_method_wallet IS NOT OLD.payment_method_wallet
   OR NEW.payment_method_charge_id IS NOT OLD.payment_method_charge_id
   OR NEW.payment_method_event_id IS NOT OLD.payment_method_event_id
 )
BEGIN
  SELECT RAISE(ABORT, 'stripe_payment_method_immutable');
END;

CREATE TRIGGER stripe_checkout_portal_capability_state_insert
BEFORE INSERT ON stripe_checkout_sessions
WHEN (NEW.portal_capability_hash IS NULL) IS NOT (NEW.portal_capability_expires_at IS NULL)
  OR (NEW.portal_capability_revoked_at IS NOT NULL AND NEW.portal_capability_hash IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'stripe_checkout_portal_capability_state_invalid');
END;

CREATE TRIGGER stripe_checkout_portal_capability_state_update
BEFORE UPDATE OF portal_capability_hash, portal_capability_expires_at, portal_capability_revoked_at
ON stripe_checkout_sessions
WHEN (NEW.portal_capability_hash IS NULL) IS NOT (NEW.portal_capability_expires_at IS NULL)
  OR (NEW.portal_capability_revoked_at IS NOT NULL AND NEW.portal_capability_hash IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'stripe_checkout_portal_capability_state_invalid');
END;

CREATE UNIQUE INDEX idx_stripe_gifts_payment_intent
  ON stripe_gifts(stripe_payment_intent_id)
  WHERE stripe_payment_intent_id IS NOT NULL;
CREATE UNIQUE INDEX idx_stripe_gifts_invoice
  ON stripe_gifts(stripe_invoice_id)
  WHERE stripe_invoice_id IS NOT NULL;
CREATE INDEX idx_stripe_gifts_subscription
  ON stripe_gifts(stripe_subscription_id, settled_at)
  WHERE stripe_subscription_id IS NOT NULL;
CREATE INDEX idx_stripe_gifts_annual_range
  ON stripe_gifts(settled_at, id, checkout_id)
  WHERE status IN ('PAID', 'PARTIALLY_REFUNDED', 'REFUNDED');
CREATE INDEX idx_stripe_gifts_annual_donor_range
  ON stripe_gifts(LOWER(TRIM(donor_email)), settled_at, id)
  WHERE status IN ('PAID', 'PARTIALLY_REFUNDED', 'REFUNDED');

CREATE TRIGGER stripe_gifts_require_gift_type
BEFORE INSERT ON stripe_gifts
WHEN NEW.gift_type = 'UNSPECIFIED'
BEGIN
  SELECT RAISE(ABORT, 'gift_type_required');
END;

CREATE TRIGGER stripe_gift_retention_material_insert
AFTER INSERT ON stripe_gifts
BEGIN
  UPDATE stripe_retention_material_state SET mutation_epoch = mutation_epoch + 1 WHERE singleton = 1;
END;

CREATE TRIGGER stripe_gift_retention_material_update
AFTER UPDATE ON stripe_gifts
BEGIN
  UPDATE stripe_retention_material_state SET mutation_epoch = mutation_epoch + 1 WHERE singleton = 1;
END;

CREATE TRIGGER stripe_gift_retention_material_delete
AFTER DELETE ON stripe_gifts
BEGIN
  UPDATE stripe_retention_material_state SET mutation_epoch = mutation_epoch + 1 WHERE singleton = 1;
END;

CREATE TRIGGER stripe_gift_retention_generation_insert
AFTER INSERT ON stripe_gifts
BEGIN
  INSERT OR IGNORE INTO stripe_retention_generations (table_name, row_id)
  VALUES ('stripe_gifts', NEW.id);
END;

CREATE TRIGGER stripe_gift_retention_generation_delete
AFTER DELETE ON stripe_gifts
BEGIN
  DELETE FROM stripe_retention_generations
   WHERE table_name = 'stripe_gifts' AND row_id = OLD.id;
END;

CREATE TRIGGER stripe_gift_retention_generation_update
AFTER UPDATE OF id, checkout_id ON stripe_gifts
WHEN NEW.id IS NOT OLD.id OR NEW.checkout_id IS NOT OLD.checkout_id
BEGIN
  DELETE FROM stripe_retention_generations
   WHERE table_name = 'stripe_gifts' AND row_id = OLD.id;
  INSERT INTO stripe_retention_generations (table_name, row_id)
  VALUES ('stripe_gifts', NEW.id);
END;

CREATE TRIGGER stripe_gifts_prevent_gift_type_downgrade
BEFORE UPDATE OF gift_type ON stripe_gifts
WHEN OLD.gift_type IN ('TITHE', 'OFFERING')
 AND NEW.gift_type = 'UNSPECIFIED'
BEGIN
  SELECT RAISE(ABORT, 'stripe_gift_type_downgrade');
END;

CREATE TRIGGER stripe_gift_payment_method_immutable
BEFORE UPDATE OF payment_method_type, payment_method_wallet,
  payment_method_charge_id, payment_method_event_id
ON stripe_gifts
WHEN OLD.payment_method_type IS NOT NULL
 AND OLD.payment_method_type <> 'legacy_stripe'
 AND (
   NEW.payment_method_type IS NOT OLD.payment_method_type
   OR NEW.payment_method_wallet IS NOT OLD.payment_method_wallet
   OR NEW.payment_method_charge_id IS NOT OLD.payment_method_charge_id
   OR NEW.payment_method_event_id IS NOT OLD.payment_method_event_id
 )
BEGIN
  SELECT RAISE(ABORT, 'stripe_payment_method_immutable');
END;

CREATE INDEX idx_stripe_invoice_settlements_pending
  ON stripe_invoice_settlements(status, updated_at);

CREATE TRIGGER stripe_invoice_settlement_retention_material_insert
AFTER INSERT ON stripe_invoice_settlements
BEGIN
  UPDATE stripe_retention_material_state SET mutation_epoch = mutation_epoch + 1 WHERE singleton = 1;
END;

CREATE TRIGGER stripe_invoice_settlement_retention_material_update
AFTER UPDATE ON stripe_invoice_settlements
BEGIN
  UPDATE stripe_retention_material_state SET mutation_epoch = mutation_epoch + 1 WHERE singleton = 1;
END;

CREATE TRIGGER stripe_invoice_settlement_retention_material_delete
AFTER DELETE ON stripe_invoice_settlements
BEGIN
  UPDATE stripe_retention_material_state SET mutation_epoch = mutation_epoch + 1 WHERE singleton = 1;
END;

CREATE TRIGGER stripe_invoice_settlement_retention_generation_insert
AFTER INSERT ON stripe_invoice_settlements
BEGIN
  INSERT OR IGNORE INTO stripe_invoice_settlement_retention_generations (row_id)
  VALUES (NEW.invoice_id);
END;

CREATE TRIGGER stripe_invoice_settlement_retention_generation_delete
AFTER DELETE ON stripe_invoice_settlements
BEGIN
  DELETE FROM stripe_invoice_settlement_retention_generations
   WHERE row_id = OLD.invoice_id;
END;

CREATE TRIGGER stripe_invoice_settlement_retention_generation_update
AFTER UPDATE OF invoice_id, checkout_id, gift_id ON stripe_invoice_settlements
WHEN NEW.invoice_id IS NOT OLD.invoice_id
  OR NEW.checkout_id IS NOT OLD.checkout_id
  OR NEW.gift_id IS NOT OLD.gift_id
BEGIN
  DELETE FROM stripe_invoice_settlement_retention_generations
   WHERE row_id = OLD.invoice_id;
  INSERT INTO stripe_invoice_settlement_retention_generations (row_id)
  VALUES (NEW.invoice_id);
END;

CREATE TRIGGER stripe_invoice_payment_method_immutable
BEFORE UPDATE OF payment_method_type, payment_method_wallet,
  payment_method_charge_id, payment_method_event_id,
  payment_method_payment_intent_id, payment_method_amount_cents,
  payment_method_livemode
ON stripe_invoice_settlements
WHEN OLD.payment_method_type IS NOT NULL
 AND OLD.payment_method_type <> 'legacy_stripe'
 AND (
   NEW.payment_method_type IS NOT OLD.payment_method_type
   OR NEW.payment_method_wallet IS NOT OLD.payment_method_wallet
   OR NEW.payment_method_charge_id IS NOT OLD.payment_method_charge_id
   OR NEW.payment_method_event_id IS NOT OLD.payment_method_event_id
   OR NEW.payment_method_payment_intent_id IS NOT OLD.payment_method_payment_intent_id
   OR NEW.payment_method_amount_cents IS NOT OLD.payment_method_amount_cents
   OR NEW.payment_method_livemode IS NOT OLD.payment_method_livemode
 )
BEGIN
  SELECT RAISE(ABORT, 'stripe_payment_method_immutable');
END;

CREATE INDEX idx_stripe_acknowledgments_retry
  ON stripe_acknowledgment_deliveries(status, retry_safe, updated_at);
CREATE INDEX idx_stripe_acknowledgment_due
  ON stripe_acknowledgment_deliveries(status, retry_safe, next_attempt_at, created_at, id);
CREATE INDEX idx_stripe_acknowledgment_gift_revision
  ON stripe_acknowledgment_deliveries(gift_id, revision DESC);

CREATE TRIGGER stripe_acknowledgment_identity_immutable
BEFORE UPDATE OF gift_id, revision, kind, supersedes_delivery_id,
  evidence_refunded_amount_cents
ON stripe_acknowledgment_deliveries
BEGIN
  SELECT RAISE(ABORT, 'stripe_acknowledgment_identity_immutable');
END;

CREATE TRIGGER stripe_acknowledgment_snapshot_immutable
BEFORE UPDATE OF snapshot_hash, snapshot_json
ON stripe_acknowledgment_deliveries
WHEN OLD.snapshot_hash IS NOT NULL OR OLD.snapshot_json IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'stripe_acknowledgment_snapshot_immutable');
END;

CREATE TRIGGER stripe_acknowledgment_retention_material_insert
AFTER INSERT ON stripe_acknowledgment_deliveries
BEGIN
  UPDATE stripe_retention_material_state SET mutation_epoch = mutation_epoch + 1 WHERE singleton = 1;
END;

CREATE TRIGGER stripe_acknowledgment_retention_material_update
AFTER UPDATE ON stripe_acknowledgment_deliveries
BEGIN
  UPDATE stripe_retention_material_state SET mutation_epoch = mutation_epoch + 1 WHERE singleton = 1;
END;

CREATE TRIGGER stripe_acknowledgment_retention_material_delete
AFTER DELETE ON stripe_acknowledgment_deliveries
BEGIN
  UPDATE stripe_retention_material_state SET mutation_epoch = mutation_epoch + 1 WHERE singleton = 1;
END;

CREATE TRIGGER stripe_acknowledgment_retention_generation_insert
AFTER INSERT ON stripe_acknowledgment_deliveries
BEGIN
  INSERT OR IGNORE INTO stripe_retention_generations (table_name, row_id)
  VALUES ('stripe_acknowledgment_deliveries', NEW.id);
END;

CREATE TRIGGER stripe_acknowledgment_retention_generation_delete
AFTER DELETE ON stripe_acknowledgment_deliveries
BEGIN
  DELETE FROM stripe_retention_generations
   WHERE table_name = 'stripe_acknowledgment_deliveries' AND row_id = OLD.id;
END;

CREATE TRIGGER stripe_acknowledgment_retention_generation_update
AFTER UPDATE OF id, gift_id ON stripe_acknowledgment_deliveries
WHEN NEW.id IS NOT OLD.id OR NEW.gift_id IS NOT OLD.gift_id
BEGIN
  DELETE FROM stripe_retention_generations
   WHERE table_name = 'stripe_acknowledgment_deliveries' AND row_id = OLD.id;
  INSERT INTO stripe_retention_generations (table_name, row_id)
  VALUES ('stripe_acknowledgment_deliveries', NEW.id);
END;

CREATE TRIGGER stripe_suppressed_gift_acknowledgment_forbidden
BEFORE INSERT ON stripe_acknowledgment_deliveries
WHEN (SELECT acknowledgment_suppressed FROM stripe_gifts WHERE id = NEW.gift_id) = 1
BEGIN
  SELECT RAISE(ABORT, 'stripe_acknowledgment_suppressed');
END;
