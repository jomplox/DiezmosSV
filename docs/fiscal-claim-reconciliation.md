# Fiscal outcome reconciliation

A non-null `dte_documents.fiscal_operation_claim_id` means an MH-facing call may have reached the external service, but its terminal result is not known locally. The claim has no automatic expiry. Queue redelivery, scheduled retry, manual retry, receipt resend, invalidation, and status-dependent exports fail closed while the relevant claim is present.

The application shows **Resultado fiscal pendiente de conciliación**, the operation kind, and the claim timestamp. Reconciliation is restricted to a deployment operator because an incorrect release can authorize a duplicate legal submission.

## Evidence first

1. Record the document id, `codigo_generacion`, `numero_control`, status, `fiscal_operation_claim_id`, `fiscal_operation_claimed_at`, `fiscal_operation_kind`, and `fiscal_operation_event_id`. Do not copy donor data into the incident.
2. For `INVALIDATION`, verify that `fiscal_operation_event_id` names exactly one `SIGNED` `dte_events` row whose `document_id` is the document and whose `event_type` is `INVALIDACION`. When it is null, see [Invalidation not sent](#invalidation-not-sent).
3. Check that exact operation through an authoritative MH channel. A timeout, connection reset, HTTP 408/429/5xx, empty or malformed 2xx body, missing local audit, or elapsed time is not proof that MH did not process it.
4. If the claim belongs to a fiscal correction, record its `fiscal_corrections` row too: `id`, `status`, and `mh_dispatch_started_at`. A claim id that starts with `fiscal_correction_` belongs to the correction of a payment, and the rest of it is the correction's `id`. One that starts with `fiscal_claim_` belongs to the correction of a rejected CDE, and is that row's `fiscal_claim_id`. See [Correction not sent](#correction-not-sent) when `mh_dispatch_started_at` is null.
5. Preserve the MH case/reference and a second-person approval. Take a D1 backup and keep issuance/invalidation quiesced during the incident change.

## Outcome 1: still unknown

Leave the document, event, and all four claim columns unchanged. Do not retry, resend a receipt, export the document as definitively accepted, or create a replacement operation. Escalate with MH and retain the evidence.

## Supported atomic execution

Do not put `BEGIN`, `BEGIN IMMEDIATE`, or `COMMIT` in a Wrangler D1 file: D1 executes a `--file` batch transactionally and rejects embedded transaction statements. Prefer a reviewed one-use maintenance Worker that passes bound statements to `env.DB.batch([...])` and checks every returned `meta.changes` value.

If the reviewed incident uses Wrangler instead, place only the approved statements (no transaction wrappers) in an out-of-tree `0600` file and run the exact environment command:

```bash
node scripts/run-private-wrangler.mjs d1 execute diezmossv-staging-example --env staging --remote --file "$RECONCILIATION_SQL"
node scripts/run-private-wrangler.mjs d1 execute diezmossv-production-example --env production --remote --file "$RECONCILIATION_SQL"
```

Run only one of those commands. The operator must verify the target database first, inspect the per-statement results, and require the change counts specified below. Never paste a generic claim-clear statement into the console.

## Outcome 2: MH confirms NOT_RECEIVED

MH must explicitly confirm that the exact operation was not received. Use a unique reconciliation id, audit id, and timestamp. The expected document status is the status captured during evidence collection; do not use a wildcard.

### Transmission NOT_RECEIVED

The atomic batch must contain exactly these effects:

1. Update one document using all of these predicates: exact document id, exact claim id, exact expected status, `fiscal_operation_kind = 'TRANSMISSION'`, and `fiscal_operation_event_id IS NULL`.
2. Clear `fiscal_operation_claim_id`, `fiscal_operation_claimed_at`, `fiscal_operation_kind`, and `fiscal_operation_event_id`; stamp the unique reconciliation timestamp in `updated_at`. Do not change the document status or fiscal identity.
3. Insert one `FISCAL_CLAIM_RELEASED_AFTER_RECONCILIATION` audit row only when that same document has the reconciliation timestamp, all claim fields are null, and the expected status is unchanged. Metadata must contain `outcome: NOT_RECEIVED`, the non-secret MH reference, operation kind, prior claim id, and reconciliation id.

When a fiscal correction holds the claim, close it in the same batch, first. Left in `REVIEW_REQUIRED` it blocks every later step: the retry of a payment's CDE answers 409, and a rejected CDE cannot be corrected again.

These are the statements. Replace each `:name` with its recorded value, or bind it. Leave the first one out when no correction holds the claim, or when the correction is already `FAILED`.

```sql
UPDATE fiscal_corrections
   SET status = 'FAILED',
       failure_code = 'MH_NOT_RECEIVED',
       failure_message = 'Hacienda confirmó que no recibió el CDE corregido.',
       completed_at = :reconciled_at,
       updated_at = :reconciled_at
 WHERE id = :correction_id
   AND status IN ('PROCESSING', 'REVIEW_REQUIRED')
   AND mh_dispatch_started_at IS NOT NULL
   AND (fiscal_claim_id = :claim_id OR 'fiscal_correction_' || id = :claim_id)
   AND EXISTS (
     SELECT 1 FROM dte_documents
      WHERE id = :document_id
        AND status = :expected_status
        AND fiscal_operation_claim_id = :claim_id
        AND fiscal_operation_kind = 'TRANSMISSION'
        AND fiscal_operation_event_id IS NULL
   );

UPDATE dte_documents
   SET fiscal_operation_claim_id = NULL,
       fiscal_operation_claimed_at = NULL,
       fiscal_operation_kind = NULL,
       fiscal_operation_event_id = NULL,
       updated_at = :reconciled_at
 WHERE id = :document_id
   AND status = :expected_status
   AND fiscal_operation_claim_id = :claim_id
   AND fiscal_operation_kind = 'TRANSMISSION'
   AND fiscal_operation_event_id IS NULL
   AND NOT EXISTS (
     SELECT 1 FROM fiscal_corrections
      WHERE status IN ('QUEUED', 'PROCESSING', 'REVIEW_REQUIRED')
        AND (fiscal_claim_id = :claim_id OR 'fiscal_correction_' || id = :claim_id)
   );

INSERT INTO audit_logs (id, actor_type, action, entity_type, entity_id, summary, metadata_json)
SELECT :audit_id, 'SYSTEM', 'FISCAL_CLAIM_RELEASED_AFTER_RECONCILIATION', 'dte_document', id,
       'Operación fiscal liberada tras la conciliación',
       json_object(
         'outcome', 'NOT_RECEIVED',
         'mhReference', :mh_reference,
         'operationKind', 'TRANSMISSION',
         'priorClaimId', :claim_id,
         'reconciliationId', :reconciliation_id
       )
  FROM dte_documents
 WHERE id = :document_id
   AND status = :expected_status
   AND updated_at = :reconciled_at
   AND fiscal_operation_claim_id IS NULL
   AND fiscal_operation_claimed_at IS NULL
   AND fiscal_operation_kind IS NULL
   AND fiscal_operation_event_id IS NULL;
```

Every statement run must report `changes = 1`. Otherwise stop and do not retry.

#### Send the CDE again

Releasing the claim sends nothing. It also takes the CDE out of **Fallos** and ends the daily alert, so finish this step before closing the incident. Restore normal issuance first.

- If `transmission_deferred_at` is set, the scheduled job sends the CDE on its next run, within 15 minutes. **Reintentar DTE** is not available for it.
- Otherwise nothing sends it by itself. Search for the CDE by its generation code and press **Reintentar DTE** once. It sends the same signed CDE, with the corrected data if there was a correction.

The incident closes when the CDE is `ACCEPTED` or `REJECTED`. If the new attempt also ends without a result, the CDE has a new claim: start again from the evidence.

### Correction not sent

The alert **Corrección de CDE sin enviar a Hacienda** means that a correction holds the claim and its `mh_dispatch_started_at` is null. The Worker writes that column just before it calls MH and does not send without it, so this correction sent nothing and there is nothing to ask MH.

- `QUEUED` or `PROCESSING`: change nothing. The scheduled job puts the correction back in the queue every 15 minutes. Find out why the queue does not finish it.
- `FAILED`: only the correction of a payment stays like this. The next step depends on the status of the CDE.
  - `SIGNED`: run the second and third statements of [Transmission NOT_RECEIVED](#transmission-not_received), where `:expected_status` is `'SIGNED'`, with `mh_dispatch_started_at IS NULL` as the reference, and send the CDE again as described there.
  - Any other status, such as `PENDING`: change nothing. Keep the claim and escalate to whoever maintains the application, with the correction's `failure_code`. **Reintentar DTE** answers 409 for a `PENDING` CDE, so a released one could not be sent, and it would leave **Fallos** and end the daily alert.

### Invalidation not sent

The alert **Invalidación de CDE sin enviar a Hacienda** means that an invalidation holds the claim and `fiscal_operation_event_id` is null. The Worker stores the event before it calls MH, so this invalidation sent nothing and there is nothing to ask MH. The CDE is still valid.

Run the second and third statements of [Transmission NOT_RECEIVED](#transmission-not_received) with `'INVALIDATION'` in place of `'TRANSMISSION'`, where `:expected_status` is `'ACCEPTED'`, and with `fiscal_operation_event_id IS NULL` as the reference. Each must report `changes = 1`. The operator can then invalidate the CDE again, if its legal window is still open.

### Invalidation NOT_RECEIVED

The atomic batch must bind the exact `fiscal_operation_event_id` and perform these ordered, mutually dependent effects:

1. Update exactly one event from `SIGNED` to `FAILED` with `mh_estado = 'NOT_RECEIVED'`, the non-secret MH reference/reconciliation id in `mh_observaciones_json`, and predicates for exact event id, document id, and `event_type = 'INVALIDACION'`. The event update must also require an existing document with the exact claim id, expected status, `fiscal_operation_kind = 'INVALIDATION'`, and matching `fiscal_operation_event_id`.
2. Update exactly that document using the same claim/status/kind/event predicates and an `EXISTS` check for the event's unique NOT_RECEIVED reconciliation marker. Clear all four claim columns and stamp the reconciliation timestamp; keep the document `ACCEPTED`.
3. Insert one `FISCAL_CLAIM_RELEASED_AFTER_RECONCILIATION` audit row only when both the event marker and reconciled document state match.

The event update, document update, and audit insert must each report `changes = 1`. A different event, a latest-event lookup, or an event left `SIGNED` is not acceptable. Once verified, the ordinary operator route may create one new claimed invalidation.

## Outcome 3: MH confirms a definitive result

Never clear a definitive result merely to retry. Implement a reviewed incident batch that persists the terminal result under the exact current owner and verifies one changed row per required statement.

### Definitive transmission result

- Require exact document id, claim id, expected `SIGNED` status, `fiscal_operation_kind = 'TRANSMISSION'`, and `fiscal_operation_event_id IS NULL`.
- For acceptance, persist `status = 'ACCEPTED'`, `sello_recibido`, MH state/observations, and `accepted_at`; clear all four claim columns; set `post_accept_finalized_at = NULL`; and insert `DTE_ACCEPTED` audit evidence in the same batch.
- For explicit rejection, persist `status = 'REJECTED'`, the MH state/observations, and null acceptance/seal fields; clear all four claim columns; and insert `DTE_REJECTED` audit evidence in the same batch.
- If a fiscal correction holds the claim, set its row to the same `ACCEPTED` or `REJECTED` status, with `completed_at`, in the same batch. Left in `REVIEW_REQUIRED`, it blocks the next correction.
- After an accepted batch, the scheduled post-accept finalizer must first win `post_accept_finalization_claim_id`, complete the correlated donation intent and definitive `dteReceipt`, then owner-qualify `post_accept_finalized_at`. Immediately before the external email call it sets `post_accept_email_dispatch_started_at`. A stale lease with a null dispatch marker may be recovered automatically; a non-null marker without `SENT` or `FAILED` delivery evidence is outcome-ambiguous and remains locked for operator reconciliation. HTTP-provider sends carry the stable key `dte-email:<document id>:dteReceipt`; the finalization claim protects providers without idempotency support. Verify the intent/document link, one sent-or-explicitly-failed/skipped delivery record, the terminal audit, and cleared finalization-claim and dispatch-marker columns before closing the incident. If the intent cannot be correlated exactly, leave finalization pending and stop.

### Definitive invalidation result

- Require exact document id, claim id, expected `ACCEPTED` status, `fiscal_operation_kind = 'INVALIDATION'`, and exact `fiscal_operation_event_id`.
- Require that exact event to belong to the document, have `event_type = 'INVALIDACION'`, and still be `SIGNED`.
- For acceptance, atomically set that event to `ACCEPTED` with its MH evidence, set the document to `INVALIDATED`, clear all four claim columns, and insert `DTE_INVALIDATED` audit evidence.
- For explicit rejection, atomically set that event to `REJECTED` with its MH evidence, keep the document `ACCEPTED`, clear all four claim columns, and insert `DTE_INVALIDATION_REJECTED` audit evidence.
- After accepted invalidation, send the invalidation notice exactly once through a reviewed incident action, following **Sending an invalidation notice by hand** below, and record its delivery/audit evidence. The scheduled job never sends this one: it only settles notices the Worker itself saved, with a claim token, when MH answered it directly. A rejected invalidation sends no invalidation notice.

For every definitive path, verify the exact document/event terminal state, claim fields, audit, intent (when applicable), and email evidence before restoring normal operations. Never use a latest-event query, partial direct edit, or bulk claim clear.

## An accepted CDE that is not finalized

The alert **CDE aceptado sin terminar** means that MH accepted the CDE over an hour ago and `post_accept_finalized_at` is still null. In **Fallos** it is **Comprobante por completar**. The CDE is valid and there is nothing to ask MH. Do not send it again and do not issue another one. What is unfinished is the donation intent, the donor's receipt, or the audits.

Read `post_accept_finalization_claim_id` and `post_accept_email_dispatch_started_at` of that CDE, and its `dteReceipt` rows in `email_deliveries`:

- `post_accept_email_dispatch_started_at` is null: the scheduled job tries again every 15 minutes. Its error is in Workers Logs as `post_accept_finalization_failed` or `accepted_wompi_finalization_failed`. Fix the cause, and the next run finishes the CDE.
- It is not null, and no `dteReceipt` row is `SENT` or `FAILED`: the receipt may have reached the donor, so nothing tries again. Ask the e-mail provider first, and then follow the last point of [Definitive transmission result](#definitive-transmission-result).

The CDE leaves **Fallos** and the daily alert ends when it is finalized.

## Sending an invalidation notice by hand

A notice sent by hand while the Worker is sending the same one reaches the donor twice, and nothing in the database can stop that. So check its state first, every time.

**Reenviar aviso** in the panel is the safe way: it takes the same claim as the scheduled job and records the notice. Send by hand only what the panel refuses.

1. Read the notices of that CDE. This changes nothing:

   ```bash
   node scripts/run-private-wrangler.mjs d1 execute diezmossv-production-example --env production --remote --command "SELECT id, status, retry_safe, outcome_class, failure_code, claim_attempted_at, sent_at, claim_token IS NOT NULL AS saved_by_worker FROM email_deliveries WHERE document_id = 'dte_11111111-1111-4111-8111-111111111111' AND email_type = 'dteInvalidation' ORDER BY created_at, id;"
   ```

2. Decide from what it returns. The first line that fits any of its rows applies:

   | What the query returns | What to do |
   |---|---|
   | A row with `status = 'SENT'` | Nothing. The donor was sent the notice. |
   | `saved_by_worker = 1` with `status = 'PENDING'` | Do not send. It is being sent, or the scheduled job still has it. Check again later. |
   | `saved_by_worker = 1` with `status = 'FAILED'` and `retry_safe = 0` | The job is finished with this CDE and a person decides. In the panel it is in **Fallos** with **Aviso por revisar**. With `outcome_class = 'UNKNOWN'`, ask the e-mail provider whether it arrived: the panel refuses to send it again, so if it did not, send it by hand. Otherwise press **Reenviar aviso**. |
   | `saved_by_worker = 1` with `status = 'FAILED'` and `retry_safe = 1` | Do not send. The scheduled job still has it, for up to 24 hours. Check again later. |
   | No row, or only rows with `saved_by_worker = 0` and none `SENT` | The job has nothing to send. Press **Reenviar aviso**. If it refuses because of an old row with no known result, send it by hand. |

3. Send it once. Record it at once, before any other step of the incident: one `email_deliveries` row with `status = 'SENT'`, `email_type = 'dteInvalidation'`, the document id, the address it went to, `sent_at`, and no claim token. From then on the job neither sends that notice nor alerts about it, and the CDE leaves **Fallos**. If another means reached the donor, record that the same way and say how in the audit row.

## Sending a CDE that is still PENDING

A CDE can stay `PENDING` when its message was dead-lettered before the CDE was signed. The alert is **Mensaje de emisión agotó reintentos** and the CDE is in **Fallos**. Nothing sends it by itself, and **Reintentar DTE** answers 409. A new message on the issuance queue sends it.

1. Read the CDE. This changes nothing:

   ```bash
   node scripts/run-private-wrangler.mjs d1 execute diezmossv-production-example --env production --remote --command "SELECT id, status, signed_jws IS NOT NULL AS signed, fiscal_operation_claim_id IS NOT NULL AS claimed, transmission_deferred_at IS NOT NULL AS deferred, sello_recibido IS NOT NULL OR mh_estado IS NOT NULL AS mh_answered, (SELECT COUNT(*) FROM fiscal_corrections WHERE status IN ('QUEUED', 'PROCESSING', 'REVIEW_REQUIRED') AND (document_id = dte_documents.id OR wompi_event_id = dte_documents.wompi_event_id)) AS open_corrections FROM dte_documents WHERE codigo_generacion = '11111111-1111-4111-8111-111111111111';"
   ```

2. Go on only if it returns one row with `status = 'PENDING'` and `0` in the other five columns. The Worker signs a CDE and stores the signature before it sends it, so one with `signed = 0` never reached MH. In any other case do not send the message:

   | What the query returns | What to do |
   |---|---|
   | `claimed = 1` | MH may have the CDE. Follow this runbook from [Evidence first](#evidence-first). |
   | `open_corrections` above `0` | The correction sends it. The scheduled job puts one that stopped back in the queue. |
   | `deferred = 1` | The scheduled job sends it. |
   | `status = 'SIGNED'` and `0` in `claimed`, `deferred` and `open_corrections` | Press **Reintentar DTE** once. |
   | Anything else | Stop and find out why. |

3. In the Cloudflare dashboard open **Queues**, the issuance queue of that deployment (not the one that ends in `-dlq`), **Messages**, **Send**. Choose **JSON** and send this once, with the `id` that the query returned:

   ```json
   {"advancedDocumentId": "dte_11111111-1111-4111-8111-111111111111"}
   ```

   Use this message for a CDE of a payment too. Its original message would send it as well, but if that one were dead-lettered again there would be no second alert.

4. Run the query again after a minute. The incident closes when the CDE is `ACCEPTED` or `REJECTED`. If it is still `PENDING`, do not send another message: the queue tries this one four times, and then a new alert arrives. Look for the cause in the Worker's logs. If it is `claimed = 1`, its result is not known: follow this runbook from [Evidence first](#evidence-first).
