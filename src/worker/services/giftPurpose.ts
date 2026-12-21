import type { Env } from "../types";
import { isRecord } from "../utils/guards";

// The label shares one line of the receipt with its caption.
const MAX_LABEL_LENGTH = 60;

export class GiftPurposeError extends Error {
  readonly code = "invalid_gift_purpose";

  constructor() {
    super("No pudimos reconocer el destino de su ofrenda. Abra de nuevo el enlace que recibió e inténtelo otra vez.");
    this.name = "GiftPurposeError";
  }
}

// A campaign site may send a short code with the gift; GIFT_PURPOSES maps each code
// to the label its receipt prints. A code without a usable label is rejected here,
// before the gift is given, because its receipt could not name the purpose.
export function resolveGiftPurpose(env: Pick<Env, "GIFT_PURPOSES">, code: unknown): string | null {
  if (code == null) return null;
  const purposes = configuredPurposes(env.GIFT_PURPOSES);
  const label = typeof code === "string" && Object.hasOwn(purposes, code) ? purposes[code] : null;
  const text = typeof label === "string" ? label.trim() : "";
  if (!text || text.length > MAX_LABEL_LENGTH) throw new GiftPurposeError();
  return text;
}

function configuredPurposes(json: string | undefined): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(json ?? "{}");
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}
