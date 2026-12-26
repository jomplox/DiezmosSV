import { elSalvadorDayKey } from "../../../src/shared/elSalvadorCalendar";
import { buildCdeDocument, buildDirectCdeDocument, cdeDocumentSummary } from "../../../src/worker/domain/dteBuilder";
import type { CreateDonationIntentInput } from "../../../src/worker/storage/repository/donationIntents";
import { Repository } from "../../../src/worker/storage/repository";
import type { Ambiente, DonationIntentRecord, DteDocumentRecord, EmisorConfig, WompiWebhook } from "../../../src/worker/types";
import { sha256Hex, utf8Bytes } from "../../../src/worker/utils/encoding";
import { emisorConfig } from "./dteFixtures";

// Each helper states one domain fact and records it the way the Worker does, through the
// real Repository, so the rows it names hold together as the Worker's do. Values a test does
// not name get a valid default. For a setting, call `Repository.setSetting`.
//
// Not recorded: the audit log and email deliveries that go with each fact, and the link id
// that ties a Wompi payment to its donation intent. A test that reads those records them.

/** An enabled account with an open session. `headers` signs a request in as it. */
export async function seedAccount(
  db: D1Database,
  { role = "ADMIN", email = `${role.toLowerCase()}@example.org`, name = "Example Person" }: {
    role?: "VIEWER" | "OPERATOR" | "ADMIN" | "OWNER";
    email?: string;
    name?: string;
  } = {}
): Promise<{ id: string; email: string; token: string; headers: { Authorization: string } }> {
  const repo = new Repository(db);
  const user = await repo.createUser({ email, name, role, passwordHash: "hash", passwordSalt: "salt" });
  const token = crypto.randomUUID();
  recorded(await repo.createSessionIfCredentialsCurrent({
    userId: String(user.id),
    expectedPasswordHash: "hash",
    expectedPasswordSalt: "salt",
    expectedEmail: String(user.email),
    expectedAuthGeneration: 0,
    tokenHash: await sha256Hex(utf8Bytes(token)),
    expiresAt: new Date(Date.now() + 86_400_000).toISOString()
  }), "session");
  return { id: String(user.id), email: String(user.email), token, headers: { Authorization: `Bearer ${token}` } };
}

/** A donation intent whose Wompi link is ready, or COMPLETED by the CDE in `documentId`. */
export async function seedDonationIntent(
  db: D1Database,
  { documentId, createdAt, ...input }: Partial<CreateDonationIntentInput> & { documentId?: string; createdAt?: string } = {}
): Promise<DonationIntentRecord> {
  const repo = new Repository(db);
  const { id } = await repo.createDonationIntent({
    id: `di_${crypto.randomUUID()}`,
    amountCents: 2550,
    donorName: null,
    donorDocumentType: "13",
    donorDocument: "10000001-9",
    donorEmail: null,
    donorPhone: null,
    direccionDepartamento: "06",
    direccionMunicipio: "22",
    direccionDistrito: "01",
    direccionComplemento: "San Salvador",
    donorPais: null,
    giftType: "DIEZMO",
    clientIp: null,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    datosTokenHash: null,
    providerCreationClaimId: crypto.randomUUID(),
    ...input
  });
  const idEnlace = nextLinkId++;
  await repo.attachIntentLink(id, {
    idEnlace,
    urlEnlace: `https://s.wompi.sv/${idEnlace}`,
    urlEnlaceLargo: `https://pagos.wompi.sv/IntentoPago/Redirect?id=${idEnlace}`
  });
  if (documentId) {
    await repo.markIntentPaid(id, idEnlace);
    recorded(await repo.markIntentCompleted(id, documentId), "completed intent");
  }
  // The Worker leaves created_at to the database clock, so a past date is written here.
  if (createdAt) await db.prepare("UPDATE donation_intents SET created_at = ? WHERE id = ?").bind(createdAt, id).run();
  return (await repo.getDonationIntent(id))!;
}

let nextLinkId = 100_001;

interface CdeFacts {
  /** SIGNED waits for MH; ACCEPTED has also been through post-accept finalization. */
  status?: "SIGNED" | "ACCEPTED" | "REJECTED";
  environment?: Ambiente;
  amountCents?: number;
  donorName?: string;
  donorEmail?: string | null;
  /** The DUI on the payment; without one the CDE says SIN-DOCUMENTO. */
  donorDui?: string;
  issuedAt?: string;
  /** The approved Wompi payment behind the CDE; its event is recorded too. */
  transactionId?: string;
  /** Issues it from the admin panel for this payment instead, with no Wompi event. */
  quickCdePayment?: { providerLabel: string; reference: string; authorization: string };
}

/** A signed CDE with the document the Worker would build for it. */
export async function seedCde(
  db: D1Database,
  {
    status = "SIGNED",
    environment = "00",
    amountCents = 2550,
    donorName = "Example Person",
    donorEmail = "donor@example.org",
    donorDui,
    issuedAt = new Date().toISOString(),
    transactionId = crypto.randomUUID(),
    quickCdePayment
  }: CdeFacts = {}
): Promise<DteDocumentRecord> {
  const repo = new Repository(db);
  const config = emisorConfig() as EmisorConfig;
  const issuedDay = elSalvadorDayKey(issuedAt);
  const amount = (amountCents / 100).toFixed(2);
  let id: string;
  if (quickCdePayment) {
    const plainJson = buildDirectCdeDocument(
      { amount, donorName, donorEmail: donorEmail ?? undefined, donorDocument: "10000001-9" },
      config,
      {
        sequence: await repo.nextControlSequence(environment, config.controlPrefix, issuedDay),
        environment,
        issuedAt: new Date(issuedAt),
        payment: quickCdePayment
      }
    );
    ({ id } = await repo.createDteDocument({ ...cdeDocumentSummary(plainJson), wompiEventId: null, plainJson, issuedAt }));
  } else {
    const payment: WompiWebhook = {
      IdCuenta: "account",
      FechaTransaccion: issuedAt,
      Monto: amount,
      IdTransaccion: transactionId,
      ResultadoTransaccion: "ExitosaAprobada",
      EsProductiva: environment === "01",
      Cliente: { Nombre: donorName, EMail: donorEmail ?? undefined, DocumentoIdentidad: donorDui }
    };
    const event = await repo.insertWompiEvent(payment, JSON.stringify(payment), {}, environment);
    if (event.kind !== "inserted") throw new Error(`transaction ${transactionId} is already seeded`);
    const wompiEventId = event.record.id;
    const attemptId = await repo.claimInitialWompiIssuanceAttempt(wompiEventId);
    recorded(await repo.markWompiIssuanceProcessing(wompiEventId, attemptId!), "issuance attempt");
    const issuanceClaimId = crypto.randomUUID();
    recorded(await repo.claimWompiEventIssuance(wompiEventId, issuanceClaimId), "issuance claim");
    const reserved = await repo.reserveWompiDocumentIdentifiers(wompiEventId, environment, config.controlPrefix, issuedDay);
    const plainJson = buildCdeDocument(payment, config, { ...reserved, environment, issuedAt: new Date(issuedAt) });
    const document = await repo.createClaimedWompiDteDocument({
      ...cdeDocumentSummary(plainJson),
      wompiEventId,
      issuanceClaimId,
      plainJson,
      issuedAt
    });
    recorded(document !== null, "CDE");
    id = document!.id;
  }

  const jws = "header.payload.signature";
  recorded(await repo.updateDocumentSigned(id, jws, "PENDING"), "signature");
  if (status !== "SIGNED") {
    const claim = crypto.randomUUID();
    const accepted = status === "ACCEPTED";
    recorded(await repo.claimDocumentTransmission(id, "SIGNED", jws, claim), "transmission claim");
    recorded(await repo.completeDocumentTransmission(id, claim, {
      status,
      sello: accepted ? `SELLO-${id}` : null,
      mhEstado: accepted ? "PROCESADO" : "RECHAZADO",
      observaciones: [],
      acceptedAt: accepted ? issuedAt : null
    }), "transmission");
    if (accepted) {
      recorded(await repo.claimDocumentPostAcceptFinalization(id, claim), "finalization claim");
      recorded(await repo.markDocumentPostAcceptFinalized(id, claim), "finalization");
    }
  }
  return (await repo.getDteDocument(id))!;
}

// Repository transitions answer false when their guard finds nothing to change.
function recorded(changed: boolean, fact: string): void {
  if (!changed) throw new Error(`seed: the repository did not record the ${fact}`);
}
