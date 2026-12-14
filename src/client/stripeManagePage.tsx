import { AlertCircle, CalendarClock, ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";
import {
  donorBrandingRequestFailed,
  resolveDonorBranding,
  unresolvedDonorBranding,
  type DonorBrandingState
} from "./branding";
import {
  DONAR_LANDING_HEADING,
  STRIPE_PORTAL_LINK_PATH,
  isStripeHostedUrl,
  stripeManageTokenFromHash
} from "./donation";
import { DonorBrandingLogo, DonarSupport } from "./donarPage";
import { markDonorBrandingSettled } from "./donorReady";
import { userFacingErrorMessage } from "./displayText";

const STRIPE_MANAGE_STEP_LABEL = "Su entrega mensual";
const STRIPE_MANAGE_OPEN_FAILED = "No pudimos abrir la administración de su entrega mensual.";

export type StripeManageFailure =
  | { kind: "expired" }
  | { kind: "canceled" }
  | { kind: "retry"; message: string };

export function stripeManageFailure(
  status: number,
  body: { error?: unknown; message?: unknown }
): StripeManageFailure {
  if (body.error === "stripe_portal_link_expired") return { kind: "expired" };
  if (body.error === "stripe_portal_link_canceled") return { kind: "canceled" };
  return {
    kind: "retry",
    message: userFacingErrorMessage(String(body.message ?? body.error ?? `HTTP ${status}`))
  };
}

// Opened from the personal link in a monthly acknowledgment email. Nothing happens
// until the donor presses the button, so a mail scanner that opens the link
// reaches no Billing Portal.
export function StripeManagePage() {
  const [token] = useState(() => stripeManageTokenFromHash(window.location.hash));
  const [failure, setFailure] = useState<StripeManageFailure | null>(
    token ? null : { kind: "expired" }
  );
  const [opening, setOpening] = useState(false);
  const [branding, setBranding] = useState<DonorBrandingState>(unresolvedDonorBranding);

  useEffect(() => {
    let cancelled = false;
    void fetch("/api/branding")
      .then((response) => response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`)))
      .then(async (data: unknown) => {
        const nextBranding = await resolveDonorBranding(data);
        if (!cancelled) setBranding(nextBranding);
      })
      .catch(() => {
        if (!cancelled) setBranding(donorBrandingRequestFailed());
      })
      .finally(markDonorBrandingSettled);
    return () => {
      cancelled = true;
    };
  }, []);

  async function openManagement() {
    if (!token || opening) return;
    setFailure(null);
    setOpening(true);
    try {
      const response = await fetch(STRIPE_PORTAL_LINK_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token })
      });
      const data = (await response.json().catch(() => ({}))) as {
        url?: unknown;
        error?: unknown;
        message?: unknown;
      };
      if (!response.ok) {
        setFailure(stripeManageFailure(response.status, data));
        return;
      }
      const allowTestHost = window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1";
      if (typeof data.url !== "string" || !isStripeHostedUrl(data.url, "billing", allowTestHost)) {
        setFailure({ kind: "retry", message: STRIPE_MANAGE_OPEN_FAILED });
        return;
      }
      window.location.assign(data.url);
    } catch {
      setFailure({ kind: "retry", message: STRIPE_MANAGE_OPEN_FAILED });
    } finally {
      setOpening(false);
    }
  }

  const closed = failure?.kind === "expired" || failure?.kind === "canceled";

  return (
    <div className="donar-screen">
      <div className="donar-card card donar-thanks donar-stripe-result">
        <DonorBrandingLogo branding={branding} />
        <h1>{DONAR_LANDING_HEADING}</h1>
        <p className="donar-step-label">{STRIPE_MANAGE_STEP_LABEL}</p>
        <div className="donar-glyph donar-result-icon">
          {closed
            ? <AlertCircle size={56} aria-hidden="true" />
            : <CalendarClock size={56} aria-hidden="true" />}
        </div>

        {failure?.kind === "expired" ? (
          <p className="donar-intro" role="alert">
            Este enlace ya venció. Use el enlace de su constancia mensual más reciente o escríbanos a{" "}
            <a className="donar-intro-organization-link" href={`mailto:${branding.supportEmail}`}>
              {branding.supportEmail}
            </a>.
          </p>
        ) : failure?.kind === "canceled" ? (
          <p className="donar-intro" role="alert">Esta entrega mensual ya fue cancelada.</p>
        ) : (
          <>
            <p className="donar-intro">
              Puede cambiar el método de su entrega mensual o cancelarla en la página segura de Stripe.
            </p>
            <button className="primary" type="button" disabled={opening} onClick={() => void openManagement()}>
              {opening ? "Abriendo…" : "Administrar mi entrega mensual"}
            </button>
          </>
        )}

        {failure?.kind === "retry" && (
          <p className="error donar-error" role="alert">
            <AlertCircle size={16} aria-hidden="true" />
            {failure.message}
          </p>
        )}
        <div className="donar-stripe-trust">
          <ShieldCheck size={18} aria-hidden="true" />
          <span>Entrega segura con Stripe</span>
        </div>
        {closed && (
          <a className="link-button donar-result-return" href="/donar?ruta=eeuu">Volver a Diezmos y Ofrendas</a>
        )}
        <DonarSupport supportEmail={branding.supportEmail} />
      </div>
    </div>
  );
}
