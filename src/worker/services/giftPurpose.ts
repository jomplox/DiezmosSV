import type { Env } from "../types";
import { isRecord } from "../utils/guards";
import { mergeEmailTemplates, type EmailTemplateSettings } from "./emailTemplates";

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
// to its label, or to { label, emails } when the campaign has its own receipt emails.
// A code without a usable label is rejected here, before the gift is given, because
// its receipt could not name the purpose. The CDE never carries the label: it holds
// only what the law asks for.
export function resolveGiftPurpose(env: Pick<Env, "GIFT_PURPOSES">, code: unknown): string | null {
  if (code == null) return null;
  const purposes = configuredPurposes(env.GIFT_PURPOSES);
  const label = typeof code === "string" && Object.hasOwn(purposes, code) ? purposeLabel(purposes[code]) : "";
  if (!label || label.length > MAX_LABEL_LENGTH) throw new GiftPurposeError();
  return label;
}

// The gift stores the label, so the campaign is found by it. A campaign without its
// own email, or with an unusable one, keeps the organization's regular template.
export function campaignEmailTemplates(
  env: Pick<Env, "GIFT_PURPOSES">,
  giftPurpose: string | null | undefined,
  templates: EmailTemplateSettings
): EmailTemplateSettings {
  if (!giftPurpose) return templates;
  const campaign = Object.values(configuredPurposes(env.GIFT_PURPOSES))
    .find((purpose) => purposeLabel(purpose) === giftPurpose);
  return isRecord(campaign) ? mergeEmailTemplates(campaign.emails, templates) : templates;
}

function purposeLabel(purpose: unknown): string {
  const label = isRecord(purpose) ? purpose.label : purpose;
  return typeof label === "string" ? label.trim() : "";
}

function configuredPurposes(json: string | undefined): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(json ?? "{}");
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}
