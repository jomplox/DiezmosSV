import { ChevronDown, RefreshCw, Search } from "lucide-react";
import { Fragment, useEffect, useRef, useState } from "react";
import { formatElSalvadorDateTime } from "../shared/legalWindows";
import type { AdminRequest } from "./adminRequest";
import { filterAuditEntries } from "./auditFilter";
import {
  AUDIT_CONTEXT_LABELS,
  auditActionLabel,
  auditActorLabel,
  auditLocationLabel,
  auditProtocolLabel,
  auditSummaryLabel,
  entityLabel,
  parseAuditContext
} from "./displayText";
import { createLoadOrder } from "./loadOrder";
import type { AuditRow } from "./types";

const PAGE_SIZE = 50;

interface AuditSectionProps {
  // The section stays mounted while the operator is signed in, so its filter and rows
  // survive a visit to another section. It loads and shows only while active. Signing out
  // unmounts it, which is what clears it for the next account.
  active: boolean;
  request: AdminRequest;
  onError: (error: unknown) => void;
}

export function AuditSection({ active, request, onError }: AuditSectionProps) {
  const [rows, setRows] = useState<AuditRow[]>([]);
  // Keyset cursor for the audit trail ("<created_at>|<id>"); null = no older pages.
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  // Requests whose answer can still land.
  const [pending, setPending] = useState<Array<{ version: number; older: boolean }>>([]);
  const [query, setQuery] = useState("");
  const loadOrder = useRef(createLoadOrder());

  function load(cursor: string | null) {
    const { version, land, reportsFailure } = loadOrder.current.start();
    setPending((current) => [...current, { version, older: cursor !== null }]);
    const older = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
    void request.json<{ audit: AuditRow[]; nextCursor: string | null }>(`/api/audit?limit=${PAGE_SIZE}${older}`)
      .then((page) => {
        if (!land()) return;
        setRows((current) => (cursor ? [...current, ...page.audit] : page.audit));
        setNextCursor(page.nextCursor);
        // What was asked for earlier can no longer land.
        setPending((current) => current.filter((entry) => entry.version > version));
      })
      .catch((error) => {
        setPending((current) => current.filter((entry) => entry.version !== version));
        if (reportsFailure()) onError(error);
      });
  }

  useEffect(() => {
    if (!active) return;
    load(null);
    return () => {
      loadOrder.current.leave();
    };
  }, [active]);

  if (!active) return null;
  // The text filter works over everything loaded so far.
  const visible = filterAuditEntries(rows, query);
  return (
    <section className="single-panel">
      <div className="toolbar">
        <label className="search">
          <Search size={16} />
          <input
            placeholder="Filtrar por acción, documento o usuario"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            aria-label="Filtrar auditoría"
          />
        </label>
        <button onClick={() => load(null)}>
          <RefreshCw size={16} />
          Actualizar
        </button>
      </div>
      <AuditTable rows={visible} />
      <div className="audit-pagination">
        <small>
          {query.trim()
            ? `${visible.length} de ${rows.length} registros cargados coinciden con el filtro.`
            : `${rows.length} registros cargados.`}
        </small>
        {/* An older page continues the first one on screen, so it waits for a reload to finish. */}
        {nextCursor && (
          <button type="button" disabled={pending.length > 0} onClick={() => load(nextCursor)}>
            {pending.some((entry) => entry.older) ? "Cargando…" : "Cargar más"}
          </button>
        )}
      </div>
    </section>
  );
}

function AuditTable({ rows }: { rows: AuditRow[] }) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  return (
    <div className="table-scroll">
      <table>
        <thead><tr><th></th><th>Usuario</th><th>Acción</th><th>Entidad</th><th>Resumen</th><th>IP</th><th className="numeric">Fecha</th></tr></thead>
        <tbody>
          {rows.map((row) => {
            const context = parseAuditContext(row.actor_context);
            const hasDetail = Boolean(context || row.actor_ip);
            const expanded = expandedId === row.id;
            return (
              <Fragment key={row.id}>
                <tr className={hasDetail ? "audit-row audit-row-expandable" : "audit-row"}>
                  <td className="audit-expand-cell">
                    {hasDetail && (
                      <button
                        type="button"
                        className={expanded ? "audit-expand-toggle expanded" : "audit-expand-toggle"}
                        aria-label={expanded ? "Ocultar contexto" : "Ver contexto"}
                        aria-expanded={expanded}
                        onClick={() => setExpandedId(expanded ? null : row.id)}
                      >
                        <ChevronDown size={16} />
                      </button>
                    )}
                  </td>
                  <td className="audit-actor" title={row.actor_email ?? undefined}>{auditActorLabel(row)}</td>
                  <td>{auditActionLabel(row.action)}</td>
                  <td>{entityLabel(row.entity_type)}</td>
                  <td>{auditSummaryLabel(row.summary)}</td>
                  <td className="audit-ip">{row.actor_ip ?? "—"}</td>
                  <td className="numeric">{formatElSalvadorDateTime(row.created_at)}</td>
                </tr>
                {expanded && hasDetail && (
                  <tr className="audit-detail-row">
                    <td></td>
                    <td colSpan={6}>
                      <AuditContextDetail ip={row.actor_ip ?? null} context={context} />
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function AuditContextDetail({ ip, context }: { ip: string | null; context: ReturnType<typeof parseAuditContext> }) {
  const location = auditLocationLabel(context);
  const protocol = auditProtocolLabel(context);
  const items: Array<{ label: string; value: string; title?: string }> = [];
  if (ip) items.push({ label: AUDIT_CONTEXT_LABELS.ip, value: ip });
  if (location) items.push({ label: AUDIT_CONTEXT_LABELS.location, value: location });
  if (context?.asOrganization) items.push({ label: AUDIT_CONTEXT_LABELS.isp, value: context.asOrganization });
  if (context?.userAgent) items.push({ label: AUDIT_CONTEXT_LABELS.browser, value: context.userAgent, title: context.userAgent });
  if (protocol) items.push({ label: AUDIT_CONTEXT_LABELS.protocol, value: protocol });
  if (items.length === 0) {
    return <span className="audit-detail-empty">Sin contexto registrado.</span>;
  }
  return (
    <dl className="audit-context-grid">
      {items.map((item) => (
        <div key={item.label} className="audit-context-item">
          <dt>{item.label}</dt>
          <dd className="audit-context-value" title={item.title}>{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}
