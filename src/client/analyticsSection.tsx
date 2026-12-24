import { useEffect, useMemo, useState } from "react";
import type { AdminRequest } from "./adminRequest";
import { analyticsRangePresets, type AnalyticsRangePreset, type AttentionCounts, type GiftTypeFilter } from "./analytics";
import { AnalyticsView } from "./analyticsView";
import { DOCUMENT_PAGE_SIZE } from "./App";
import type { AnalyticsResponse, DocumentListPage, EmissionEnvironmentState, WompiIssuanceFailureItem } from "./types";

interface AnalyticsSectionProps {
  // The section stays mounted while the operator is signed in, so its filters and last
  // figures survive a visit to another section. It loads and shows only while active.
  // Signing out unmounts it, which is what clears it for the next account.
  active: boolean;
  request: AdminRequest;
  now: Date;
  activeEnvironment: "00" | "01" | null;
  onError: (error: unknown) => void;
  onOpenFailures: () => void;
}

function customRangeSeed(): AnalyticsRangePreset {
  return analyticsRangePresets(new Date()).find((preset) => preset.id === "personalizado")!;
}

export function AnalyticsSection({ active, request, now, activeEnvironment, onError, onOpenFailures }: AnalyticsSectionProps) {
  // Presets are computed against `now` so "Este mes" tracks the calendar; the custom
  // range seeds from the "Personalizado" preset (last 90 days).
  const presets = useMemo(() => analyticsRangePresets(now), [now]);
  const [analytics, setAnalytics] = useState<AnalyticsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [environment, setEnvironment] = useState<"00" | "01" | null>(null);
  const [attention, setAttention] = useState<AttentionCounts | null>(null);
  const [presetId, setPresetId] = useState<AnalyticsRangePreset["id"]>("trimestre");
  const [customFrom, setCustomFrom] = useState(() => customRangeSeed().from);
  const [customTo, setCustomTo] = useState(() => customRangeSeed().to);
  const [giftFilter, setGiftFilter] = useState<GiftTypeFilter>("todos");

  // A non-custom preset supplies its own bounds; the custom one uses the two date inputs.
  const preset = presetId === "personalizado" ? undefined : presets.find((candidate) => candidate.id === presetId);
  const from = preset?.from ?? customFrom;
  const to = preset?.to ?? customTo;

  // Default the ambiente selector to the ACTIVE emission environment the first time the
  // section is opened (loaded lazily so the rest of the app never pays for it).
  useEffect(() => {
    if (!active || environment) return;
    let cancelled = false;
    void request.json<{ emissionEnvironment: EmissionEnvironmentState }>("/api/settings/emission-environment")
      .then((result) => {
        if (!cancelled) setEnvironment(result.emissionEnvironment.environment);
      })
      .catch(() => {
        if (!cancelled) setEnvironment("00");
      });
    return () => {
      cancelled = true;
    };
  }, [active, environment]);

  // Fetch whenever the section is active and the ambiente or range changes. Only the last
  // request may answer, so quick filter changes never flicker.
  useEffect(() => {
    if (!active || !environment || from > to) return;
    let cancelled = false;
    setLoading(true);
    const params = new URLSearchParams({ from, to, environment });
    void request.json<{ analytics: AnalyticsResponse }>(`/api/analytics?${params.toString()}`)
      .then((result) => {
        if (!cancelled) setAnalytics(result.analytics);
      })
      .catch((error) => {
        if (cancelled) return;
        setAnalytics(null);
        onError(error);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [active, environment, from, to]);

  // Operator strip: the same two requests the Fallos section makes, so the two cannot
  // disagree about what is pending. Re-read every time the section is opened; on failure
  // the strip stays hidden rather than claiming that all is well.
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    void Promise.all([
      request.json<DocumentListPage>(`/api/documents?attention=failures&limit=${DOCUMENT_PAGE_SIZE}`),
      request.json<{ failures: WompiIssuanceFailureItem[] }>("/api/wompi-events/issuance-failures")
    ])
      .then(([page, result]) => {
        if (cancelled) return;
        setAttention({
          failedDocuments: page.documents.length,
          moreFailedDocuments: page.hasMore,
          paymentsWithoutCde: result.failures.length
        });
      })
      .catch(() => {
        if (!cancelled) setAttention(null);
      });
    return () => {
      cancelled = true;
    };
  }, [active]);

  if (!active) return null;
  return (
    <AnalyticsView
      analytics={analytics}
      loading={loading}
      environment={environment ?? "00"}
      activeEnvironment={activeEnvironment}
      attention={attention}
      onOpenFailures={onOpenFailures}
      presets={presets}
      presetId={presetId}
      from={from}
      to={to}
      giftFilter={giftFilter}
      onEnvironmentChange={setEnvironment}
      onPresetChange={(nextId) => {
        setPresetId(nextId);
        // Seed the custom inputs from the chosen preset so switching to "Personalizado"
        // starts from the last-selected bounds, not stale ones.
        const chosen = presets.find((candidate) => candidate.id === nextId);
        if (chosen) {
          setCustomFrom(chosen.from);
          setCustomTo(chosen.to);
        }
      }}
      onFromChange={setCustomFrom}
      onToChange={setCustomTo}
      onGiftFilterChange={setGiftFilter}
    />
  );
}
