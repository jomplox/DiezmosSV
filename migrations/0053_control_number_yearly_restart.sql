-- The CDE control number restarts at 1 with the first CDE of each fiscal year, so it is
-- unique per ambiente and year of fecEmi instead of forever. The counter is kept per
-- series: PREFIX8 for every fecEmi up to 2026, PREFIX8@YYYY for each year after it. The
-- series key lives in document_sequences.control_prefix, wompi_events.control_prefix and
-- fiscal_corrections.reserved_control_prefix; the number itself carries only PREFIX8.
--
-- SQLite cannot drop an inline UNIQUE, so dte_documents is rebuilt with the same columns.
-- Like 0052, nothing here relies on PRAGMA defer_foreign_keys (see 0014): the rows that
-- point at a CDE are copied aside and detached first, and return after the CDEs do, so no
-- statement ever leaves a reference without its parent. Every CDE is always whole in
-- dte_documents or in dte_documents_pre0053. The tables that reference it are never
-- dropped; they keep their own definition, indexes and triggers.

CREATE TABLE dte_documents_pre0053 AS SELECT * FROM dte_documents ORDER BY rowid;
CREATE TABLE email_deliveries_pre0053 AS SELECT * FROM email_deliveries ORDER BY rowid;
CREATE TABLE fiscal_corrections_pre0053 AS SELECT * FROM fiscal_corrections ORDER BY rowid;
CREATE TABLE contingency_batch_lines_pre0053 AS SELECT * FROM contingency_batch_lines ORDER BY rowid;
-- contingency_periods points at dte_events, so its rows stay and only let go of the CDE.
CREATE TABLE dte_event_documents_pre0053 AS
  SELECT id, document_id FROM dte_events WHERE document_id IS NOT NULL;

DELETE FROM email_deliveries;
DELETE FROM fiscal_corrections;
DELETE FROM contingency_batch_lines;
UPDATE dte_events SET document_id = NULL WHERE document_id IS NOT NULL;

DROP TABLE dte_documents;

CREATE TABLE dte_documents (
  id TEXT PRIMARY KEY,
  wompi_event_id TEXT REFERENCES wompi_events(id),
  tipo_dte TEXT NOT NULL DEFAULT '15',
  environment TEXT NOT NULL CHECK (environment IN ('00', '01')),
  codigo_generacion TEXT NOT NULL UNIQUE,
  numero_control TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'PENDING',
    'SIGNED',
    'TRANSMITTED',
    'ACCEPTED',
    'REJECTED',
    'CONTINGENCY_PENDING',
    'INVALIDATED',
    'FAILED'
  )),
  plain_json TEXT NOT NULL,
  signed_jws TEXT,
  sello_recibido TEXT,
  mh_estado TEXT,
  mh_observaciones_json TEXT NOT NULL DEFAULT '[]',
  donor_email TEXT,
  donor_name TEXT,
  amount_cents INTEGER NOT NULL,
  issued_at TEXT NOT NULL,
  accepted_at TEXT,
  contingency_period_id TEXT REFERENCES contingency_periods(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  transmission_deferred_at TEXT,
  fiscal_operation_claim_id TEXT,
  fiscal_operation_claimed_at TEXT,
  fiscal_operation_kind TEXT
    CHECK (fiscal_operation_kind IN ('TRANSMISSION', 'INVALIDATION')),
  fiscal_operation_event_id TEXT,
  post_accept_finalized_at TEXT,
  post_accept_finalization_claim_id TEXT,
  post_accept_finalization_claimed_at TEXT,
  post_accept_email_dispatch_started_at TEXT,
  transmission_claim_id TEXT
);

INSERT INTO dte_documents (
  id, wompi_event_id, tipo_dte, environment, codigo_generacion, numero_control, status,
  plain_json, signed_jws, sello_recibido, mh_estado, mh_observaciones_json, donor_email,
  donor_name, amount_cents, issued_at, accepted_at, contingency_period_id, created_at,
  updated_at, transmission_deferred_at, fiscal_operation_claim_id,
  fiscal_operation_claimed_at, fiscal_operation_kind, fiscal_operation_event_id,
  post_accept_finalized_at, post_accept_finalization_claim_id,
  post_accept_finalization_claimed_at, post_accept_email_dispatch_started_at,
  transmission_claim_id
)
SELECT
  id, wompi_event_id, tipo_dte, environment, codigo_generacion, numero_control, status,
  plain_json, signed_jws, sello_recibido, mh_estado, mh_observaciones_json, donor_email,
  donor_name, amount_cents, issued_at, accepted_at, contingency_period_id, created_at,
  updated_at, transmission_deferred_at, fiscal_operation_claim_id,
  fiscal_operation_claimed_at, fiscal_operation_kind, fiscal_operation_event_id,
  post_accept_finalized_at, post_accept_finalization_claim_id,
  post_accept_finalization_claimed_at, post_accept_email_dispatch_started_at,
  transmission_claim_id
FROM dte_documents_pre0053 ORDER BY rowid;

UPDATE dte_events SET document_id = detached.document_id
  FROM dte_event_documents_pre0053 AS detached
  WHERE detached.id = dte_events.id;
INSERT INTO contingency_batch_lines SELECT * FROM contingency_batch_lines_pre0053 ORDER BY rowid;
INSERT INTO fiscal_corrections SELECT * FROM fiscal_corrections_pre0053 ORDER BY rowid;
INSERT INTO email_deliveries SELECT * FROM email_deliveries_pre0053 ORDER BY rowid;

DROP TABLE dte_event_documents_pre0053;
DROP TABLE contingency_batch_lines_pre0053;
DROP TABLE fiscal_corrections_pre0053;
DROP TABLE email_deliveries_pre0053;
DROP TABLE dte_documents_pre0053;

CREATE INDEX idx_dte_documents_status ON dte_documents(status);
CREATE INDEX idx_dte_documents_environment ON dte_documents(environment);
CREATE INDEX idx_dte_documents_wompi ON dte_documents(wompi_event_id);
CREATE INDEX idx_dte_documents_created_at_id ON dte_documents(created_at DESC, id DESC);
CREATE INDEX idx_dte_documents_status_created_at_id ON dte_documents(status, created_at DESC, id DESC);
CREATE INDEX idx_dte_documents_fiscal_claims
  ON dte_documents(fiscal_operation_claimed_at, id)
  WHERE fiscal_operation_claim_id IS NOT NULL;
CREATE UNIQUE INDEX idx_dte_documents_unique_wompi_event
  ON dte_documents(wompi_event_id)
  WHERE wompi_event_id IS NOT NULL;
CREATE INDEX idx_dte_documents_post_accept_pending
  ON dte_documents(created_at, id)
  WHERE status = 'ACCEPTED' AND post_accept_finalized_at IS NULL;
CREATE INDEX idx_dte_documents_post_accept_claims
  ON dte_documents(post_accept_finalization_claimed_at, id)
  WHERE post_accept_finalization_claim_id IS NOT NULL;
CREATE UNIQUE INDEX idx_dte_documents_wompi_unique
  ON dte_documents(wompi_event_id)
  WHERE wompi_event_id IS NOT NULL;

-- Replaces the global UNIQUE.
CREATE UNIQUE INDEX uq_dte_documents_control_year
  ON dte_documents(
    environment,
    COALESCE(substr(json_extract(plain_json, '$.identificacion.fecEmi'), 1, 4), ''),
    numero_control
  );

DROP INDEX uq_fiscal_corrections_reserved_numero;
CREATE UNIQUE INDEX uq_fiscal_corrections_reserved_numero
  ON fiscal_corrections(environment, reserved_control_prefix, reserved_numero_control)
  WHERE reserved_numero_control IS NOT NULL;

-- Same trigger as 0023, except that the number takes only the prefix of the series key.
DROP TRIGGER reserve_wompi_document_identifiers;
CREATE TRIGGER reserve_wompi_document_identifiers
AFTER UPDATE OF control_prefix, reserved_codigo_generacion ON wompi_events
FOR EACH ROW
WHEN OLD.control_prefix IS NULL
  AND OLD.control_sequence IS NULL
  AND OLD.reserved_numero_control IS NULL
  AND OLD.reserved_codigo_generacion IS NULL
  AND NEW.control_prefix IS NOT NULL
  AND NEW.reserved_codigo_generacion IS NOT NULL
BEGIN
  INSERT OR IGNORE INTO document_sequences (environment, control_prefix, next_value)
  VALUES (NEW.environment, NEW.control_prefix, 1);

  UPDATE wompi_events
  SET control_sequence = (
        SELECT next_value
        FROM document_sequences
        WHERE environment = NEW.environment
          AND control_prefix = NEW.control_prefix
      ),
      reserved_numero_control = 'DTE-15-' || substr(NEW.control_prefix, 1, 8) || '-' || printf(
        '%015d',
        (
          SELECT next_value
          FROM document_sequences
          WHERE environment = NEW.environment
            AND control_prefix = NEW.control_prefix
        )
      )
  WHERE id = NEW.id
    AND control_sequence IS NULL
    AND reserved_numero_control IS NULL;

  UPDATE document_sequences
  SET next_value = next_value + 1
  WHERE environment = NEW.environment
    AND control_prefix = NEW.control_prefix
    AND next_value = (
      SELECT control_sequence
      FROM wompi_events
      WHERE id = NEW.id
    );
END;

-- A release after 1 January, or a rollback, leaves CDEs of the new year numbered by the
-- old counter. When a series reaches a number its year already used, it jumps past the
-- highest one instead of repeating it.
CREATE TRIGGER trg_control_series_skip_used
AFTER UPDATE OF next_value ON document_sequences
FOR EACH ROW
WHEN NEW.control_prefix GLOB '*@[0-9][0-9][0-9][0-9]'
  AND EXISTS (
    SELECT 1
    FROM dte_documents
    WHERE environment = NEW.environment
      AND COALESCE(substr(json_extract(plain_json, '$.identificacion.fecEmi'), 1, 4), '')
        = substr(NEW.control_prefix, 10)
      AND numero_control
        = 'DTE-15-' || substr(NEW.control_prefix, 1, 8) || '-' || printf('%015d', NEW.next_value)
  )
BEGIN
  UPDATE document_sequences
  SET next_value = 1 + (
    SELECT MAX(CAST(substr(numero_control, -15) AS INTEGER))
    FROM dte_documents
    WHERE environment = NEW.environment
      AND COALESCE(substr(json_extract(plain_json, '$.identificacion.fecEmi'), 1, 4), '')
        = substr(NEW.control_prefix, 10)
      AND numero_control LIKE 'DTE-15-' || substr(NEW.control_prefix, 1, 8) || '-%'
  )
  WHERE environment = NEW.environment
    AND control_prefix = NEW.control_prefix;
END;
