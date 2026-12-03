import { useCallback, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { formatCents, formatCount } from "../shared/money";
import {
  DAY_LABELS,
  arrowKeyIndex,
  attentionItems,
  barLabelIndices,
  filterGiftType,
  changePct,
  formatChange,
  formatChartCents,
  formatDayRange,
  formatMonthLabel,
  formatWeekLabel,
  funnelStages,
  heatmapHourRange,
  heatmapMax,
  monthlyChartModel,
  niceScale,
  sequentialFillPct,
  weeklyStats,
  yoyChartModel,
  type AnalyticsRangePreset,
  type AttentionCounts,
  type ClientAnalytics,
  type GiftTypeFilter,
  type ValueScale,
  type YoyChartModel
} from "./analytics";
import type { AnalyticsCohortRow } from "./types";

// Analítica: tendencias de donación de todos los canales. Charts are hand-rolled SVG —
// no chart dependency — themed with the chart tokens (--chart-1 and its shades) and the
// semantic variables (--ok, --danger, --warn-accent). Each chart is drawn at its measured pixel width so axis text stays
// at its real size. Every chart carries an aria-label with a one-sentence Spanish
// summary; no animations (prefers-reduced-motion is respected by having none). Exact
// values live in a tooltip shown for the category under the pointer or reached with the
// arrow keys.

const EMPTY = "Sin donaciones en este período.";

export interface AnalyticsViewProps {
  analytics: ClientAnalytics | null;
  loading: boolean;
  environment: "00" | "01";
  activeEnvironment: "00" | "01" | null;
  // Null until the pending counts load (or when they cannot be read): the strip stays hidden.
  attention: AttentionCounts | null;
  onOpenFailures: () => void;
  presets: AnalyticsRangePreset[];
  presetId: AnalyticsRangePreset["id"];
  from: string;
  to: string;
  giftFilter: GiftTypeFilter;
  onEnvironmentChange: (environment: "00" | "01") => void;
  onPresetChange: (presetId: AnalyticsRangePreset["id"]) => void;
  onFromChange: (value: string) => void;
  onToChange: (value: string) => void;
  onGiftFilterChange: (filter: GiftTypeFilter) => void;
}

const GIFT_FILTERS: Array<{ id: GiftTypeFilter; label: string }> = [
  { id: "todos", label: "Todos" },
  { id: "diezmo", label: "Diezmo" },
  { id: "ofrenda", label: "Ofrenda" }
];

const DONOR_NAMES_RESTRICTED = "Los nombres de donantes son visibles solo para administradores.";

const SECTIONS = [
  { id: "tendencias", label: "Tendencias de donación" },
  { id: "operacion", label: "Embudo y operación" },
  { id: "profundo", label: "Análisis profundo" }
] as const;
type SectionId = (typeof SECTIONS)[number]["id"];

const GRANULARITIES = [
  { id: "mensual", label: "Mensual" },
  { id: "semanal", label: "Semanal" }
] as const;
type Granularity = (typeof GRANULARITIES)[number]["id"];

export function AnalyticsView(props: AnalyticsViewProps) {
  const { analytics } = props;
  const [section, setSection] = useState<SectionId>("tendencias");
  return (
    <div className="analytics-view">
      <AnalyticsFilters {...props} />
      {props.attention && <AttentionStrip counts={props.attention} onOpenFailures={props.onOpenFailures} />}
      {props.loading && !analytics ? (
        <p className="analytics-card analytics-empty">Cargando analítica…</p>
      ) : !analytics ? (
        <p className="analytics-card analytics-empty">{EMPTY}</p>
      ) : !analytics.hasData ? (
        <>
          <p className="analytics-card analytics-empty">{EMPTY}</p>
          <div className="analytics-panel">
            <div className="analytics-grid">
              <TodayCards analytics={analytics} />
            </div>
          </div>
        </>
      ) : (
        <>
          <KpiRow summary={analytics.summary} />
          <SectionTabs active={section} onChange={setSection} />
          {section === "tendencias" && (
            <GivingTrendsPanel analytics={analytics} giftFilter={props.giftFilter} onGiftFilterChange={props.onGiftFilterChange} />
          )}
          {section === "operacion" && <FunnelOperationsPanel analytics={analytics} />}
          {section === "profundo" && <DeepAnalysisPanel analytics={analytics} />}
        </>
      )}
    </div>
  );
}

// The operator's question — is anything stuck? — answered before any chart, and for
// every period and ambiente: it counts what the Fallos view currently lists.
function AttentionStrip({ counts, onOpenFailures }: { counts: AttentionCounts; onOpenFailures: () => void }) {
  const items = attentionItems(counts);
  return (
    <section className={items.length > 0 ? "analytics-attention pending" : "analytics-attention"} aria-label="Pendientes de operación">
      {items.length > 0 ? (
        <>
          <p>
            <strong>Requiere atención:</strong> {items.join(" · ")}
          </p>
          <button type="button" onClick={onOpenFailures}>
            Abrir Fallos
          </button>
        </>
      ) : (
        <p>Sin fallos pendientes. Todo en orden.</p>
      )}
    </section>
  );
}

function AnalyticsFilters(props: AnalyticsViewProps) {
  const showCustom = props.presetId === "personalizado";
  return (
    <section className="analytics-filters" aria-label="Filtros">
      <div className="analytics-filter-row">
        <label className="analytics-field">
          <span>Ambiente</span>
          <select value={props.environment} onChange={(event) => props.onEnvironmentChange(event.target.value as "00" | "01")}>
            <option value="00">Pruebas (00)</option>
            <option value="01">Producción (01)</option>
          </select>
        </label>
        <label className="analytics-field">
          <span>Período</span>
          <select value={props.presetId} onChange={(event) => props.onPresetChange(event.target.value as AnalyticsRangePreset["id"])}>
            {props.presets.map((preset) => (
              <option key={preset.id} value={preset.id}>
                {preset.label}
              </option>
            ))}
          </select>
        </label>
        {showCustom && (
          <>
            <label className="analytics-field">
              <span>Desde</span>
              <input type="date" value={props.from} max={props.to} onChange={(event) => props.onFromChange(event.target.value)} />
            </label>
            <label className="analytics-field">
              <span>Hasta</span>
              <input type="date" value={props.to} min={props.from} onChange={(event) => props.onToChange(event.target.value)} />
            </label>
          </>
        )}
        <p className="analytics-note">Los totales y los gráficos incluyen todos los canales.</p>
      </div>
      {props.activeEnvironment && props.environment !== props.activeEnvironment && (
        <p className="analytics-note">
          Está viendo el ambiente {props.environment === "01" ? "Producción" : "Pruebas"}; el ambiente de emisión activo es{" "}
          {props.activeEnvironment === "01" ? "Producción" : "Pruebas"}.
        </p>
      )}
    </section>
  );
}

// Headline figures for the selected period, ahead of every chart.
const CHANNEL_LABELS = { ONLINE: "En línea (Wompi)", STRIPE: "Stripe (EE. UU.)", MANUAL: "CDE emitidos a mano" } as const;

// Gifts from every channel, read against the period before and the same period last
// year. The year presets make both comparisons the same period, shown once.
function KpiRow({ summary }: { summary: ClientAnalytics["summary"] }) {
  const { previous, lastYear } = summary;
  const before = `el período anterior (${formatDayRange(previous.range)})`;
  const yearAgo = "el mismo período del año anterior";
  const sameComparison = previous.range.from === lastYear.range.from && previous.range.to === lastYear.range.to;
  const channels = summary.channels.filter((channel) => channel.count > 0);
  return (
    <dl className="analytics-kpis">
      <div>
        <dt>Total del período</dt>
        <dd>{formatCents(summary.totalCents)}</dd>
        {!sameComparison && <Change current={summary.totalCents} comparison={previous.totalCents} against={before} />}
        <Change current={summary.totalCents} comparison={lastYear.totalCents} against={yearAgo} />
      </div>
      <div>
        <dt>Donaciones</dt>
        <dd>{formatCount(summary.count)}</dd>
        {!sameComparison && <Change current={summary.count} comparison={previous.count} against={before} />}
        <Change current={summary.count} comparison={lastYear.count} against={yearAgo} />
      </div>
      <div>
        <dt>Donación promedio</dt>
        <dd>{formatCents(summary.count > 0 ? Math.round(summary.totalCents / summary.count) : 0)}</dd>
      </div>
      {channels.length > 0 && (
        <div className="analytics-kpi-channels">
          <dt>Por canal</dt>
          <dd>
            <ul>
              {channels.map((channel) => (
                <li key={channel.channel}>
                  <span>{CHANNEL_LABELS[channel.channel]}</span>
                  <strong>{formatCents(channel.totalCents)}</strong>
                  <small>
                    {Math.round((channel.totalCents / summary.totalCents) * 100)} % · {formatCount(channel.count)}{" "}
                    {channel.count === 1 ? "donación" : "donaciones"}
                  </small>
                </li>
              ))}
            </ul>
          </dd>
        </div>
      )}
    </dl>
  );
}

function Segmented<T extends string>({
  label,
  options,
  value,
  onChange
}: {
  label: string;
  options: ReadonlyArray<{ id: T; label: string }>;
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <div className="analytics-segmented" role="group" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          className={value === option.id ? "active" : ""}
          aria-pressed={value === option.id}
          onClick={() => onChange(option.id)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

// One section shows at a time. Arrow keys move between tabs; the selected tab is the
// only one in the tab order.
function SectionTabs({ active, onChange }: { active: SectionId; onChange: (section: SectionId) => void }) {
  return (
    <div className="analytics-tabs" role="tablist" aria-label="Secciones de analítica">
      {SECTIONS.map((section, index) => (
        <button
          key={section.id}
          type="button"
          role="tab"
          id={`analytics-tab-${section.id}`}
          aria-selected={section.id === active}
          aria-controls={`analytics-panel-${section.id}`}
          tabIndex={section.id === active ? 0 : -1}
          onClick={() => onChange(section.id)}
          onKeyDown={(event) => {
            const next = arrowKeyIndex(event.key, index, SECTIONS.length);
            if (typeof next !== "number" || next === index) {
              return;
            }
            event.preventDefault();
            onChange(SECTIONS[next].id);
            (event.currentTarget.parentElement?.children[next] as HTMLElement | undefined)?.focus();
          }}
        >
          {section.label}
        </button>
      ))}
    </div>
  );
}

function Section({ id, summary, children }: { id: SectionId; summary: string; children: ReactNode }) {
  const title = SECTIONS.find((section) => section.id === id)?.label;
  return (
    <div className="analytics-panel" role="tabpanel" id={`analytics-panel-${id}`} aria-labelledby={`analytics-tab-${id}`}>
      <h2 className="visually-hidden">{title}</h2>
      <p className="analytics-section-summary">{summary}</p>
      <div className="analytics-grid">{children}</div>
    </div>
  );
}

// ----- Giving trends -----

function GivingTrendsPanel({
  analytics,
  giftFilter,
  onGiftFilterChange
}: {
  analytics: ClientAnalytics;
  giftFilter: GiftTypeFilter;
  onGiftFilterChange: (filter: GiftTypeFilter) => void;
}) {
  const series = filterGiftType(analytics, giftFilter);
  const monthly = monthlyChartModel(series);
  const yoy = yoyChartModel(analytics.giving.yoy);
  const giftLabel =
    giftFilter === "todos" ? "todas las donaciones aceptadas" : giftFilter === "diezmo" ? "los diezmos aceptados" : "las ofrendas aceptadas";
  // The month still in progress is drawn muted: its total is partial, not a drop.
  const currentMonthKey = analytics.projection.currentMonthKey;
  const hasCurrentMonth = monthly.points.some((point) => point.key === currentMonthKey);
  // A single month is one bar, so a period that short opens on the weekly series.
  const [chosenGranularity, setGranularity] = useState<Granularity | null>(null);
  const granularity = chosenGranularity ?? (monthly.points.length <= 1 ? "semanal" : "mensual");
  const weekStats = weeklyStats(analytics.giving.weekly.map((point) => ({ key: point.key, value: point.totalCents })));
  return (
    <Section id="tendencias" summary="Totales aceptados por mes y por semana, comparativo interanual y donantes.">
      <ChartCard
        title={granularity === "mensual" ? "Total mensual" : "Recaudo semanal"}
        summary={
          granularity === "mensual"
            ? `Total mensual de ${giftLabel} en el período.${hasCurrentMonth ? " El mes en curso aparece atenuado." : ""}`
            : `Total aceptado por semana, de lunes a domingo.${
                weekStats.peak
                  ? ` Promedio semanal ${formatCents(weekStats.average)}. Mejor semana: ${formatCents(weekStats.peak.value)} (semana del ${formatWeekLabel(weekStats.peak.key)}).`
                  : ""
              }`
        }
        span={yoy.hasPrior ? 4 : 6}
        control={
          // Only the monthly totals are split by gift type, so the switch sits on this
          // chart and leaves with it when the weekly series is showing.
          <div className="analytics-card-controls">
            {granularity === "mensual" && (
              <Segmented label="Filtrar por tipo de donación" options={GIFT_FILTERS} value={giftFilter} onChange={onGiftFilterChange} />
            )}
            <Segmented label="Granularidad del recaudo" options={GRANULARITIES} value={granularity} onChange={setGranularity} />
          </div>
        }
      >
        {granularity === "semanal" ? (
          analytics.giving.weekly.length === 0 ? (
            <Empty />
          ) : (
            <WeeklyGiving weekly={analytics.giving.weekly} />
          )
        ) : monthly.points.length === 0 ? (
          <Empty />
        ) : (
          <BarChart
            data={monthly.points.map((point) => ({ key: point.key, values: [point.totalCents] }))}
            axis={monthAxis(monthly.points.map((point) => point.key))}
            series={[{ label: "total" }]}
            formatAxis={formatChartCents}
            mutedKey={currentMonthKey}
            describe={(key, values) => {
              const count = monthly.points.find((point) => point.key === key)?.count ?? 0;
              return {
                label: `${formatMonthLabel(key)}${key === currentMonthKey ? " (mes en curso)" : ""}`,
                lines: [`${formatCents(values[0])}${count > 0 ? ` · ${formatCount(count)} ${count === 1 ? "donación" : "donaciones"}` : ""}`]
              };
            }}
            ariaLabel={`Total mensual; el mes más alto suma ${formatCents(monthly.maxCents)}.`}
          />
        )}
      </ChartCard>
      {yoy.hasPrior ? (
        <ChartCard
          title="Interanual"
          summary="Año en curso contra el año anterior, mes a mes."
          span={2}
          legend={<Legend items={[{ label: "Año en curso", tone: "line" }, { label: "Año anterior", tone: "prior" }]} />}
        >
          <YoyChart model={yoy} />
        </ChartCard>
      ) : (
        <p className="analytics-collapsed-note">Interanual: disponible cuando exista un año anterior para comparar.</p>
      )}
      <ChartCard
        title="Diezmo vs. Ofrenda"
        summary="Reparto mensual entre diezmos y ofrendas. Los CDE emitidos a mano no llevan tipo y no aparecen."
        span={3}
        legend={<Legend items={[{ label: "Diezmo", tone: "accent" }, { label: "Ofrenda", tone: "soft" }]} />}
      >
        {analytics.giving.giftSplit.length === 0 ? (
          <Empty />
        ) : (
          <BarChart
            data={analytics.giving.giftSplit.map((point) => ({ key: point.key, values: [point.diezmoCents, point.ofrendaCents] }))}
            axis={monthAxis(analytics.giving.giftSplit.map((point) => point.key))}
            series={[{ label: "diezmo" }, { label: "ofrenda", tone: "soft" }]}
            formatAxis={formatChartCents}
            describe={(key, values) => ({ label: formatMonthLabel(key), lines: [`Diezmo ${formatCents(values[0])}`, `Ofrenda ${formatCents(values[1])}`] })}
            ariaLabel="Reparto mensual entre diezmos y ofrendas (barras apiladas)."
          />
        )}
      </ChartCard>
      <ChartCard title="Top 10 donantes recurrentes" summary="Donantes con más donaciones aceptadas; solo nombre y correo." span={3} tall>
        {!analytics.donorDetail ? (
          <p className="analytics-stat analytics-muted">{DONOR_NAMES_RESTRICTED}</p>
        ) : analytics.giving.topDonors.length === 0 ? (
          <Empty />
        ) : (
          <div className="analytics-table-scroll">
            <table className="analytics-table">
              <thead>
                <tr>
                  <th>Donante</th>
                  <th className="numeric">Donaciones</th>
                  <th className="numeric">Total</th>
                </tr>
              </thead>
              <tbody>
                {analytics.giving.topDonors.map((donor) => (
                  <tr key={`${donor.donorName}:${donor.donorEmail ?? ""}`}>
                    <td>
                      <div className="analytics-donor-name">{donor.donorName}</div>
                      {donor.donorEmail && <div className="analytics-donor-email">{donor.donorEmail}</div>}
                    </td>
                    <td className="numeric">{formatCount(donor.count)}</td>
                    <td className="numeric">{formatCents(donor.totalCents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </ChartCard>
      <ChartCard
        title="Nuevos vs. recurrentes"
        summary="Donantes nuevos y recurrentes por mes."
        span={3}
        legend={<Legend items={[{ label: "Nuevos", tone: "accent" }, { label: "Recurrentes", tone: "soft" }]} />}
      >
        {analytics.giving.donorMix.length === 0 ? (
          <Empty />
        ) : (
          <BarChart
            data={analytics.giving.donorMix.map((point) => ({ key: point.key, values: [point.returningDonors, point.newDonors] }))}
            axis={monthAxis(analytics.giving.donorMix.map((point) => point.key))}
            series={[{ label: "recurrentes", tone: "soft" }, { label: "nuevos" }]}
            formatAxis={formatCount}
            integer
            describe={(key, values) => ({ label: formatMonthLabel(key), lines: [`${formatCount(values[1])} nuevos`, `${formatCount(values[0])} recurrentes`] })}
            ariaLabel="Donantes nuevos y recurrentes por mes (barras apiladas)."
          />
        )}
      </ChartCard>
      <ChartCard
        title="Distribución geográfica"
        summary="Donaciones con dirección del donante: en línea por departamento (CAT-012) y municipio (CAT-013), del extranjero por país. Los CDE emitidos a mano no cuentan."
        span={6}
      >
        <GeographyLists analytics={analytics} />
      </ChartCard>
    </Section>
  );
}

function Change({ current, comparison, against }: { current: number; comparison: number; against: string }) {
  const pct = changePct(current, comparison);
  return <dd className="analytics-kpi-change">{pct === null ? `Sin donaciones en ${against}` : `${formatChange(pct)} vs. ${against}`}</dd>;
}

function WeeklyGiving({ weekly }: { weekly: ClientAnalytics["giving"]["weekly"] }) {
  const stats = weeklyStats(weekly.map((point) => ({ key: point.key, value: point.totalCents })));
  return (
    <BarChart
      data={weekly.map((point) => ({ key: point.key, values: [point.totalCents] }))}
      axis={weekAxis(weekly.map((point) => point.key))}
      series={[{ label: "total" }]}
      formatAxis={formatChartCents}
      describe={(key, values) => {
        const count = weekly.find((point) => point.key === key)?.count ?? 0;
        return {
          label: `Semana del ${formatWeekLabel(key)}`,
          lines: [`${formatCents(values[0])} · ${formatCount(count)} ${count === 1 ? "donación" : "donaciones"}`]
        };
      }}
      ariaLabel={`Recaudo semanal; promedio ${formatCents(stats.average)} por semana.`}
    />
  );
}

// ----- Funnel & operations -----

function FunnelOperationsPanel({ analytics }: { analytics: ClientAnalytics }) {
  const stages = funnelStages(analytics.funnel);
  const maxCount = stages.reduce((max, stage) => Math.max(max, stage.count), 0);
  return (
    <Section id="operacion" summary="Embudo de conversión, salud del Ministerio de Hacienda y entregabilidad de correo.">
      <ChartCard title="Embudo de conversión" summary="Intenciones en línea creadas, con datos, pagadas y completadas, con su caída por etapa." span={2}>
        {analytics.funnel.created === 0 ? (
          <Empty />
        ) : (
          <div className="analytics-funnel" role="img" aria-label="Embudo de conversión de las donaciones en línea.">
            {stages.map((stage) => (
              <div key={stage.label} className="analytics-funnel-row">
                <div className="analytics-funnel-label">{stage.label}</div>
                <div className="analytics-funnel-track">
                  <div className="analytics-funnel-bar" style={{ width: `${maxCount > 0 ? (stage.count / maxCount) * 100 : 0}%` }} />
                  <span className="analytics-funnel-count">{formatCount(stage.count)}</span>
                </div>
                <div className="analytics-funnel-drop">{stage.dropPct > 0 ? `−${stage.dropPct}%` : ""}</div>
              </div>
            ))}
            <p className="analytics-stat">
              Mediana de creada a pagada: <strong>{formatCount(analytics.funnel.medianMinutesToPay)} min</strong>
            </p>
          </div>
        )}
      </ChartCard>
      <ChartCard title="Salud del Ministerio de Hacienda" summary="Tiempo de emisión a aceptación, rechazos y transmisiones diferidas." span={2}>
        <dl className="analytics-figures">
          <div>
            <dt>Latencia mediana</dt>
            <dd>{formatCount(analytics.mhHealth.medianLatencySeconds)} s</dd>
          </div>
          <div>
            <dt>Percentil 90</dt>
            <dd>{formatCount(analytics.mhHealth.p90LatencySeconds)} s</dd>
          </div>
        </dl>
        <h4 className="analytics-subtitle">Rechazos por semana</h4>
        {analytics.mhHealth.weeklyRejections.length > 0 ? (
          <BarChart
            data={analytics.mhHealth.weeklyRejections.map((point) => ({ key: point.key, values: [point.count] }))}
            axis={weekAxis(analytics.mhHealth.weeklyRejections.map((point) => point.key))}
            series={[{ label: "rechazos", tone: "danger" }]}
            formatAxis={formatCount}
            integer
            height={COMPACT_CHART_HEIGHT}
            describe={(key, values) => ({ label: `Semana del ${formatWeekLabel(key)}`, lines: [`${formatCount(values[0])} ${values[0] === 1 ? "rechazo" : "rechazos"}`] })}
            ariaLabel="Rechazos por semana."
          />
        ) : (
          <p className="analytics-stat analytics-muted">Sin rechazos en el período.</p>
        )}
        {analytics.mhHealth.weeklyDeferred.length > 0 && (
          <>
            <h4 className="analytics-subtitle">Transmisiones diferidas por semana</h4>
            <BarChart
              data={analytics.mhHealth.weeklyDeferred.map((point) => ({ key: point.key, values: [point.count] }))}
              axis={weekAxis(analytics.mhHealth.weeklyDeferred.map((point) => point.key))}
              series={[{ label: "diferidas", tone: "warn" }]}
              formatAxis={formatCount}
              integer
              height={COMPACT_CHART_HEIGHT}
              describe={(key, values) => ({ label: `Semana del ${formatWeekLabel(key)}`, lines: [`${formatCount(values[0])} ${values[0] === 1 ? "diferida" : "diferidas"}`] })}
              ariaLabel="Transmisiones diferidas por semana."
            />
          </>
        )}
      </ChartCard>
      <ChartCard
        title="Entregabilidad de correo"
        summary="Correos enviados y fallidos por semana."
        span={2}
        legend={<Legend items={[{ label: "Enviados", tone: "ok" }, { label: "Fallidos", tone: "danger" }]} />}
      >
        {analytics.email.weekly.length === 0 ? (
          <p className="analytics-empty-small">Sin correos en este período.</p>
        ) : (
          <BarChart
            data={analytics.email.weekly.map((point) => ({ key: point.key, values: [point.sent, point.failed] }))}
            axis={weekAxis(analytics.email.weekly.map((point) => point.key))}
            series={[{ label: "enviados", tone: "ok" }, { label: "fallidos", tone: "danger" }]}
            formatAxis={formatCount}
            integer
            describe={(key, values) => ({ label: `Semana del ${formatWeekLabel(key)}`, lines: [`${formatCount(values[0])} enviados`, `${formatCount(values[1])} fallidos`] })}
            ariaLabel="Correos enviados y fallidos por semana."
          />
        )}
      </ChartCard>
    </Section>
  );
}

// ----- Deep analysis -----

function DeepAnalysisPanel({ analytics }: { analytics: ClientAnalytics }) {
  return (
    <Section id="profundo" summary="Retención por cohortes, mapa de calor, donantes inactivos y proyección.">
      <ChartCard title="Retención por cohortes" summary="Porcentaje de cada cohorte de primer mes que vuelve a donar en meses posteriores." span={6}>
        {analytics.cohorts.length === 0 ? <Empty /> : <CohortGrid cohorts={analytics.cohorts} />}
      </ChartCard>
      <ChartCard title="Mapa de calor (día × hora)" summary="Donaciones en línea y de Stripe por día de la semana y hora, en hora de El Salvador. Los CDE emitidos a mano no cuentan: su hora es la de emisión." span={6}>
        {analytics.heatmap.length === 0 ? <Empty /> : <Heatmap cells={analytics.heatmap} />}
      </ChartCard>
      <TodayCards analytics={analytics} />
    </Section>
  );
}

// Donantes inactivos and Proyección describe today, not the chosen period, so they are
// also shown when the period has no donations.
function TodayCards({ analytics }: { analytics: ClientAnalytics }) {
  return (
    <>
      <ChartCard title="Donantes inactivos" summary="Donaron en los 90 días previos pero no en los últimos 30." span={3}>
        {analytics.lapsed.count === 0 ? (
          <p className="analytics-stat analytics-muted">Sin donantes inactivos.</p>
        ) : (
          <>
            <dl className="analytics-figures">
              <div>
                <dt>Inactivos</dt>
                <dd>{formatCount(analytics.lapsed.count)}</dd>
              </div>
            </dl>
            {!analytics.donorDetail ? (
              <p className="analytics-stat analytics-muted">{DONOR_NAMES_RESTRICTED}</p>
            ) : (
            <div className="analytics-table-scroll">
              <table className="analytics-table">
                <thead>
                  <tr>
                    <th>Donante</th>
                    <th className="numeric">Total histórico</th>
                  </tr>
                </thead>
                <tbody>
                  {analytics.lapsed.donors.map((donor) => (
                    <tr key={`${donor.donorName}:${donor.donorEmail ?? ""}`}>
                      <td>
                        <div className="analytics-donor-name">{donor.donorName}</div>
                        {donor.donorEmail && <div className="analytics-donor-email">{donor.donorEmail}</div>}
                      </td>
                      <td className="numeric">{formatCents(donor.totalCents)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {analytics.lapsed.count > analytics.lapsed.donors.length && (
                <p className="analytics-note">
                  Se muestran los {formatCount(analytics.lapsed.donors.length)} con mayor total histórico.
                </p>
              )}
            </div>
            )}
          </>
        )}
      </ChartCard>
      <ChartCard title="Proyección" summary="Ritmo del mes en curso, promedio móvil de 3 meses y proyección simple." span={3}>
        <dl className="analytics-figures analytics-figures-stacked">
          <div>
            <dt>Mes en curso</dt>
            <dd>{formatCents(analytics.projection.currentMonthCents)}</dd>
          </div>
          <div>
            <dt>Promedio móvil (3 meses)</dt>
            <dd>{formatCents(analytics.projection.movingAverageCents)}</dd>
          </div>
          <div className="analytics-projection">
            <dt>Proyección simple del mes</dt>
            <dd>{analytics.projection.runRateCents === null ? "—" : formatCents(analytics.projection.runRateCents)}</dd>
          </div>
        </dl>
        <p className="analytics-note">
          {analytics.projection.runRateCents === null
            ? "Disponible desde el día 7 del mes: con menos días, el ritmo diario no es representativo."
            : "Proyección simple basada en el ritmo diario; no es un pronóstico."}
        </p>
      </ChartCard>
    </>
  );
}

// ----- Card chrome -----

function ChartCard({
  title,
  summary,
  span,
  tall,
  legend,
  control,
  children
}: {
  title: string;
  summary: string;
  span: 2 | 3 | 4 | 6;
  tall?: boolean;
  legend?: ReactNode;
  // A switch that changes what the card draws, shown where the legend sits.
  control?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className={`analytics-card analytics-span-${span}${tall ? " analytics-card-tall" : ""}`}>
      <div className="analytics-card-head">
        <div>
          <h3 className="analytics-card-title">{title}</h3>
          <p className="analytics-card-summary">{summary}</p>
        </div>
        {control}
        {legend}
      </div>
      {children}
    </div>
  );
}

function Legend({ items }: { items: Array<{ label: string; tone: "accent" | "soft" | "line" | "prior" | "ok" | "danger" }> }) {
  return (
    <ul className="analytics-legend">
      {items.map((item) => (
        <li key={item.label}>
          <span className={`analytics-swatch analytics-swatch-${item.tone}`} aria-hidden="true" />
          {item.label}
        </li>
      ))}
    </ul>
  );
}

function Empty() {
  return <p className="analytics-empty-small">{EMPTY}</p>;
}

// ----- Chart primitives (hand-rolled SVG) -----

const CHART_HEIGHT = 220;
const COMPACT_CHART_HEIGHT = 130;
// Approximate advance of one 11px tabular figure; used to keep labels from colliding.
const LABEL_CHAR_PX = 6.6;
const textWidth = (text: string) => text.length * LABEL_CHAR_PX;

interface AxisLabel {
  text: string;
  // Second line, shown where the year starts or changes.
  year?: string;
}

function monthAxis(keys: string[]): AxisLabel[] {
  return keys.map((key, index) => ({
    text: formatMonthLabel(key).split(" ")[0],
    year: index === 0 || key.endsWith("-01") ? key.slice(0, 4) : undefined
  }));
}

function weekAxis(keys: string[]): AxisLabel[] {
  return keys.map((key, index) => ({
    text: formatWeekLabel(key),
    year: index === 0 || key.slice(0, 4) !== keys[index - 1].slice(0, 4) ? key.slice(0, 4) : undefined
  }));
}

interface Plot {
  width: number;
  height: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
}

function plotArea(width: number, height: number, scale: ValueScale, formatAxis: (value: number) => string, axis: AxisLabel[]): Plot {
  const widestTick = Math.max(...scale.ticks.map((tick) => textWidth(formatAxis(tick))));
  const twoLineAxis = axis.some((label) => label.year);
  return { width, height, left: Math.ceil(widestTick) + 10, right: width - 4, top: 18, bottom: height - (twoLineAxis ? 36 : 22) };
}

const yAt = (plot: Plot, scale: ValueScale, value: number) => plot.bottom - ((plot.bottom - plot.top) * value) / scale.max;

// Equal category bands; bars and points sit at band centers.
function bands(plot: Plot, count: number) {
  const slot = (plot.right - plot.left) / Math.max(count, 1);
  return { slot, center: (index: number) => plot.left + slot * (index + 0.5) };
}

// Measures the chart container so the SVG is drawn at 1:1 pixels.
function useElementWidth(): [(node: HTMLDivElement | null) => void, number] {
  const [width, setWidth] = useState(0);
  const observer = useRef<ResizeObserver | null>(null);
  const ref = useCallback((node: HTMLDivElement | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!node) {
      return;
    }
    setWidth(Math.floor(node.getBoundingClientRect().width));
    if (typeof ResizeObserver === "undefined") {
      return;
    }
    observer.current = new ResizeObserver((entries) => {
      const next = Math.floor(entries[0]?.contentRect.width ?? 0);
      setWidth((current) => (current === next ? current : next));
    });
    observer.current.observe(node);
  }, []);
  return [ref, width];
}

function ChartFrame({ height, children }: { height: number; children: (width: number) => ReactNode }) {
  const [ref, width] = useElementWidth();
  return (
    <div ref={ref} className="analytics-chart" style={{ height }}>
      {width > 0 ? children(width) : null}
    </div>
  );
}

interface TooltipText {
  label: string;
  // One line per series, each with its exact value.
  lines: string[];
}

// The category under the pointer, or the one reached with the arrow keys while the chart
// has focus. Its exact values show in the chart's tooltip.
function useActiveCategory(count: number) {
  const [active, setActive] = useState<number | null>(null);
  return {
    active: active !== null && active < count ? active : null,
    setActive,
    chartProps: {
      tabIndex: 0,
      "aria-keyshortcuts": "ArrowLeft ArrowRight Home End",
      onMouseLeave: () => setActive(null),
      onBlur: () => setActive(null),
      onKeyDown: (event: KeyboardEvent<SVGSVGElement>) => {
        const next = arrowKeyIndex(event.key, active, count);
        if (next === undefined || (next === null && active === null)) {
          return;
        }
        event.preventDefault();
        setActive(next);
      }
    }
  };
}

// One full-height pointer target per category, wider than any mark; the active one is
// tinted. The click handler makes a tap activate it where hover does not exist.
function CategoryHitAreas({ plot, count, active, onActivate }: { plot: Plot; count: number; active: number | null; onActivate: (index: number) => void }) {
  const { slot } = bands(plot, count);
  return (
    <g>
      {Array.from({ length: count }, (_, index) => (
        <rect
          key={index}
          x={plot.left + slot * index}
          y={plot.top}
          width={slot}
          height={plot.bottom - plot.top}
          className={`analytics-hit${index === active ? " analytics-hit-active" : ""}`}
          onMouseEnter={() => onActivate(index)}
          onClick={() => onActivate(index)}
        />
      ))}
    </g>
  );
}

const TOOLTIP_EDGE_PX = 110;

// Stays in the DOM, empty while no category is active, so each change is announced.
// It sits above the mark and hugs the nearer side so it never leaves the chart.
function ChartTooltip({ text, x, y, width }: { text: TooltipText | null; x: number; y: number; width: number }) {
  const align = x < TOOLTIP_EDGE_PX ? "start" : x > width - TOOLTIP_EDGE_PX ? "end" : "center";
  return (
    <div className={`analytics-tooltip analytics-tooltip-${align}`} role="status" style={{ left: x, top: y }}>
      {text && (
        <>
          <span>{text.label}</span>
          {text.lines.map((line) => (
            <strong key={line}>{line}</strong>
          ))}
        </>
      )}
    </div>
  );
}

function ValueAxis({ plot, scale, format }: { plot: Plot; scale: ValueScale; format: (value: number) => string }) {
  return (
    <g aria-hidden="true">
      {scale.ticks.map((tick) => {
        const y = yAt(plot, scale, tick);
        return (
          <g key={tick}>
            <line x1={plot.left} x2={plot.right} y1={y} y2={y} className={tick === 0 ? "analytics-axis" : "analytics-gridline"} />
            <text x={plot.left - 8} y={y} dy="0.32em" textAnchor="end" className="analytics-axis-label">
              {format(tick)}
            </text>
          </g>
        );
      })}
    </g>
  );
}

// Category labels under the plot, thinned so they never overlap; the latest one and any
// label that opens a new year always show.
function CategoryAxis({ plot, labels }: { plot: Plot; labels: AxisLabel[] }) {
  const { slot, center } = bands(plot, labels.length);
  const every = Math.max(1, Math.ceil((Math.max(0, ...labels.map((label) => textWidth(label.text))) + 12) / slot));
  // A year start too close to the next one (a first week that ends in December) yields
  // to the newer year.
  const yearStarts = labels
    .flatMap((label, index) => (label.year ? [index] : []))
    .filter((start, position, starts) => position === starts.length - 1 || starts[position + 1] - start >= every);
  return (
    <g aria-hidden="true">
      {labels.map((label, index) => {
        const isYearStart = yearStarts.includes(index);
        const show = isYearStart || ((labels.length - 1 - index) % every === 0 && yearStarts.every((start) => Math.abs(start - index) >= every));
        if (!show) {
          return null;
        }
        const half = Math.max(textWidth(label.text), isYearStart ? textWidth(label.year ?? "") : 0) / 2;
        const x = Math.min(Math.max(center(index), half), plot.width - half);
        return (
          <text key={index} x={x} y={plot.bottom + 16} textAnchor="middle" className="analytics-axis-label">
            {label.text}
            {isYearStart && (
              <tspan x={x} dy={14} className="analytics-axis-year">
                {label.year}
              </tspan>
            )}
          </text>
        );
      })}
    </g>
  );
}

function YoyChart({ model }: { model: YoyChartModel }) {
  // The current year is drawn only across its months with gifts, instead of sitting at
  // zero for months outside the range or not yet reached.
  const filled = model.current.flatMap((value, index) => (value > 0 ? [index] : []));
  const firstMonth = filled[0] ?? 0;
  const lastMonth = filled[filled.length - 1] ?? -1;
  const axis = model.months.map((month) => ({ text: formatMonthLabel(`2000-${month}`).split(" ")[0] }));
  const summary = `Comparativo interanual; el mes más alto suma ${formatCents(model.maxCents)}.`;
  const { active, setActive, chartProps } = useActiveCategory(axis.length);
  const inCurrentYear = (index: number) => index >= firstMonth && index <= lastMonth;
  return (
    <ChartFrame height={CHART_HEIGHT}>
      {(width) => {
        const scale = niceScale(model.maxCents);
        const plot = plotArea(width, CHART_HEIGHT, scale, formatChartCents, axis);
        const { center } = bands(plot, axis.length);
        const path = (values: number[], from = 0, to = values.length - 1) =>
          values
            .slice(from, to + 1)
            .map((value, offset) => `${offset === 0 ? "M" : "L"}${center(from + offset).toFixed(1)},${yAt(plot, scale, value).toFixed(1)}`)
            .join(" ");
        const prior = active === null ? 0 : (model.prior[active] ?? 0);
        const current = active !== null && inCurrentYear(active) ? model.current[active] : null;
        return (
          <>
            <svg
              width={width}
              height={CHART_HEIGHT}
              viewBox={`0 0 ${width} ${CHART_HEIGHT}`}
              className="analytics-svg"
              role="img"
              aria-label={summary}
              {...chartProps}
            >
              <ValueAxis plot={plot} scale={scale} format={formatChartCents} />
              <path d={path(model.prior)} className="analytics-line analytics-line-prior" fill="none" />
              {lastMonth >= firstMonth && <path d={path(model.current, firstMonth, lastMonth)} className="analytics-line" fill="none" />}
              {model.current.map((value, index) =>
                inCurrentYear(index) ? (
                  <circle key={model.months[index]} cx={center(index)} cy={yAt(plot, scale, value)} r={4} className="analytics-dot" />
                ) : null
              )}
              <CategoryAxis plot={plot} labels={axis} />
              <CategoryHitAreas plot={plot} count={axis.length} active={active} onActivate={setActive} />
            </svg>
            <ChartTooltip
              text={
                active === null
                  ? null
                  : {
                      label: axis[active].text,
                      lines: [...(current === null ? [] : [`Año en curso ${formatCents(current)}`]), `Año anterior ${formatCents(prior)}`]
                    }
              }
              x={active === null ? 0 : center(active)}
              y={active === null ? 0 : yAt(plot, scale, Math.max(current ?? 0, prior))}
              width={width}
            />
          </>
        );
      }}
    </ChartFrame>
  );
}

// Vertical bars, stacked when there is more than one series (first series at the
// base). Only the peak and the latest total are printed; the rest read from the tooltip.
function BarChart({
  data,
  axis,
  series,
  formatAxis,
  integer,
  height = CHART_HEIGHT,
  mutedKey,
  describe,
  ariaLabel
}: {
  data: Array<{ key: string; values: number[] }>;
  axis: AxisLabel[];
  series: Array<{ label: string; tone?: "soft" | "ok" | "danger" | "warn" }>;
  formatAxis: (value: number) => string;
  integer?: boolean;
  height?: number;
  // Category drawn muted because its value is still accumulating.
  mutedKey?: string;
  describe: (key: string, values: number[]) => TooltipText;
  ariaLabel: string;
}) {
  const { active, setActive, chartProps } = useActiveCategory(data.length);
  return (
    <ChartFrame height={height}>
      {(width) => {
        const totals = data.map((datum) => datum.values.reduce((sum, value) => sum + value, 0));
        const scale = niceScale(Math.max(0, ...totals), { integer });
        const plot = plotArea(width, height, scale, formatAxis, axis);
        const { slot, center } = bands(plot, data.length);
        const barWidth = Math.max(2, Math.min(slot * 0.62, 28));
        const labelled = barLabelIndices(totals, slot, (index) => textWidth(formatAxis(totals[index])));
        const activeDatum = active === null ? null : data[active];
        return (
          <>
            <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} className="analytics-svg" role="img" aria-label={ariaLabel} {...chartProps}>
              <ValueAxis plot={plot} scale={scale} format={formatAxis} />
              {data.map((datum, index) => {
                let stacked = 0;
                return (
                  <g key={datum.key}>
                    {datum.values.map((value, seriesIndex) => {
                      if (value <= 0) {
                        return null;
                      }
                      const base = yAt(plot, scale, stacked);
                      stacked += value;
                      const top = yAt(plot, scale, stacked);
                      const tone = series[seriesIndex]?.tone;
                      return (
                        <rect
                          key={series[seriesIndex]?.label ?? seriesIndex}
                          x={center(index) - barWidth / 2}
                          y={top}
                          width={barWidth}
                          height={Math.max(base - top, 1)}
                          rx={datum.values.length === 1 ? Math.min(2, barWidth / 2) : 0}
                          className={`analytics-bar${tone ? ` analytics-bar-${tone}` : ""}${datum.key === mutedKey ? " analytics-bar-partial" : ""}`}
                        />
                      );
                    })}
                    {labelled.has(index) && index !== active && (
                      <text x={center(index)} y={yAt(plot, scale, totals[index]) - 6} textAnchor="middle" className="analytics-bar-value">
                        {formatAxis(totals[index])}
                      </text>
                    )}
                  </g>
                );
              })}
              <CategoryAxis plot={plot} labels={axis} />
              <CategoryHitAreas plot={plot} count={data.length} active={active} onActivate={setActive} />
            </svg>
            <ChartTooltip
              text={activeDatum ? describe(activeDatum.key, activeDatum.values) : null}
              x={active === null ? 0 : center(active)}
              y={active === null ? 0 : yAt(plot, scale, totals[active])}
              width={width}
            />
          </>
        );
      }}
    </ChartFrame>
  );
}

function GeographyLists({ analytics }: { analytics: ClientAnalytics }) {
  if (analytics.geography.departments.length === 0 && analytics.geography.foreign.length === 0) {
    return <Empty />;
  }
  return (
    <div className="analytics-geo">
      {analytics.geography.departments.length > 0 && (
        <GeoBucketBars title="Departamentos" buckets={analytics.geography.departments} />
      )}
      {analytics.geography.municipalities.length > 0 && (
        <GeoBucketBars title="Municipios" buckets={analytics.geography.municipalities} />
      )}
      {analytics.geography.foreign.length > 0 && <GeoBucketBars title="Extranjero" buckets={analytics.geography.foreign} />}
    </div>
  );
}

function GeoBucketBars({ title, buckets }: { title: string; buckets: ClientAnalytics["geography"]["departments"] }) {
  const max = buckets.reduce((peak, bucket) => Math.max(peak, bucket.totalCents), 0);
  return (
    <div className="analytics-geo-block">
      <h4 className="analytics-subtitle">{title}</h4>
      <ul className="analytics-geo-list" aria-label={`Distribución por ${title.toLowerCase()}.`}>
        {buckets.slice(0, 10).map((bucket) => (
          <li key={bucket.code} title={`${bucket.label}: ${formatCents(bucket.totalCents)} en ${formatCount(bucket.count)} ${bucket.count === 1 ? "donación" : "donaciones"}`}>
            <span className="analytics-geo-label">{bucket.label}</span>
            <span className="analytics-geo-track">
              <span className="analytics-geo-bar" style={{ width: `${max > 0 ? (bucket.totalCents / max) * 100 : 0}%` }} />
            </span>
            <span className="analytics-geo-value">{formatCents(bucket.totalCents)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function CohortGrid({ cohorts }: { cohorts: AnalyticsCohortRow[] }) {
  const maxOffset = cohorts.reduce((max, cohort) => Math.max(max, cohort.retention.length - 1), 0);
  const offsets = Array.from({ length: Math.min(maxOffset, 12) + 1 }, (_, index) => index);
  return (
    <div className="analytics-table-scroll">
      <table className="analytics-cohort" aria-label="Rejilla de retención por cohorte de primer mes.">
        <thead>
          <tr>
            <th>Cohorte</th>
            <th className="numeric">Tamaño</th>
            {offsets.map((offset) => (
              <th key={offset} className="numeric">
                +{offset}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {cohorts.map((cohort) => (
            <tr key={cohort.cohort}>
              <td>{formatMonthLabel(cohort.cohort)}</td>
              <td className="numeric">{formatCount(cohort.size)}</td>
              {offsets.map((offset) => {
                const value = cohort.retention[offset] ?? 0;
                return (
                  <td
                    key={offset}
                    className="numeric analytics-cohort-cell"
                    style={{ backgroundColor: `color-mix(in srgb, var(--chart-1) ${sequentialFillPct(value)}%, var(--surface))` }}
                    title={`${formatMonthLabel(cohort.cohort)}, mes +${offset}: ${value}% volvió a donar`}
                  >
                    {value > 0 ? `${value}%` : ""}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Heatmap({ cells }: { cells: ClientAnalytics["heatmap"] }) {
  const max = heatmapMax(cells);
  const byCell = new Map(cells.map((cell) => [`${cell.day}:${cell.hour}`, cell.count]));
  const range = heatmapHourRange(cells);
  const hours = Array.from({ length: range.to - range.from + 1 }, (_, index) => range.from + index);
  return (
    <>
      <p className="analytics-heatmap-help">
        Cada celda cruza un día con una hora en horario de El Salvador; cuanto más oscuro el color, más donaciones aceptadas hubo en ese bloque.
        Pase el cursor o toque una celda para ver el total exacto.
        {hours.length < 24 && " Solo se muestran las horas entre la primera y la última con donaciones."}
      </p>
      <div className="analytics-table-scroll">
        <table className="analytics-heatmap" aria-label="Mapa de calor de donaciones por día de la semana y hora, en hora de El Salvador.">
          <thead>
            <tr>
              <th />
              {hours.map((hour) => (
                <th key={hour} className="analytics-heatmap-hour">
                  {hour}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {DAY_LABELS.map((label, day) => (
              <tr key={label}>
                <th className="analytics-heatmap-day">{label}</th>
                {hours.map((hour) => {
                  const count = byCell.get(`${day}:${hour}`) ?? 0;
                  const intensity = max > 0 ? Math.round((count / max) * 100) : 0;
                  const heatmapLabel = `${label} ${hour}:00 - ${count} ${count === 1 ? "donación aceptada" : "donaciones aceptadas"}`;
                  return (
                    <td
                      key={hour}
                      className="analytics-heatmap-cell"
                      style={{ backgroundColor: count > 0 ? `color-mix(in srgb, var(--chart-1) ${sequentialFillPct(intensity)}%, var(--surface))` : undefined }}
                    >
                      <button type="button" className="analytics-heatmap-button" aria-label={heatmapLabel} title={heatmapLabel}>
                        <span className="analytics-heatmap-value" aria-hidden="true">
                          {count}
                        </span>
                      </button>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
