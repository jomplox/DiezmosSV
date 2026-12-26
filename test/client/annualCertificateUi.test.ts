import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const appSource =
  readFileSync(resolve(import.meta.dirname, "../../src/client/App.tsx"), "utf8") +
  readFileSync(resolve(import.meta.dirname, "../../src/client/exportsPanel.tsx"), "utf8");
const stylesSource = readFileSync(resolve(import.meta.dirname, "../../src/client/styles.css"), "utf8");

describe("annual certificate UI contract", () => {
  it("renders the certificate card with usted-form labels below the F960 card", () => {
    expect(appSource).toContain("Constancia anual de donaciones");
    expect(appSource).toContain("Envíe a cada donante el resumen de sus donaciones aceptadas del año.");
    // Preview table columns: donante, donaciones, total, correo.
    expect(appSource).toContain("<th>Donante</th>");
    expect(appSource).toContain(">Donaciones</th>");
    expect(appSource).toContain(">Total</th>");
    expect(appSource).toContain("<th>Correo</th>");
    expect(appSource).toContain("Enviar primera tanda");
  });

  it("offers truthful continuation of a bounded batch", () => {
    expect(appSource).toContain("Enviar siguiente tanda");
    expect(appSource).toContain("Iniciar nuevo recorrido");
    expect(appSource).toContain("Quedan donantes por procesar");
    expect(appSource).toContain("Los donantes sin correo aparecen en la vista previa pero se omiten al enviar.");
  });

  it("offers a per-row send button with its own busy label", () => {
    // Per-row action column and its usted-form label.
    expect(appSource).toContain("<th>Enviar</th>");
    // Per-row busy state keeps the active row's truthful spinner label.
    expect(appSource).toContain("certificates-send-");
    expect(appSource).toContain('const anySending = busy || rowBusy.startsWith("certificates-send")');
  });

  it("offers search and preview pagination", () => {
    // Search input with the usted-form placeholder.
    expect(appSource).toContain('placeholder="Buscar donante o correo"');
    expect(appSource).toContain("Ver más donantes");
    // Empty search result copy is distinct from the no-donations-this-year copy.
    expect(appSource).toContain("Ningún donante coincide con la búsqueda.");
    expect(stylesSource).toContain(".certificate-search");
    expect(stylesSource).toContain(".certificate-table table");
  });

  it("shows and disables oversized dossiers before a per-row send", () => {
    expect(appSource).toContain("dossierTooLarge");
    expect(appSource).toContain("Demasiados comprobantes para una sola constancia");
    expect(appSource).toContain("!donor.hasEmail || donor.dossierTooLarge");
  });

  it("does not present a bounded page as whole-year population or totals", () => {
    expect(appSource).not.toContain("preview?.donorCount");
    expect(appSource).not.toContain("preview?.withEmail");
    expect(appSource).not.toContain("preview?.totalLabel");
    expect(appSource).not.toContain("preview.matchCount");
    expect(appSource).not.toContain("Mostrando {donors.length} de");
  });

  it("owns every automatic refresh commit and retries one queued follower only once", () => {
    const dispatchStart = appSource.indexOf("function dispatchAutomaticRefresh");
    const dispatchEnd = appSource.indexOf("function resetAccountState", dispatchStart);
    const dispatchSource = appSource.slice(dispatchStart, dispatchEnd);

    expect(dispatchSource).toContain("const token = Symbol(refreshKey)");
    expect(dispatchSource).toContain("const control = automaticRefreshControl(token)");
    expect(dispatchSource).toContain("void refresh(control, load)");
    expect(dispatchSource).toContain("currentFlight.token !== token");
    expect(dispatchSource).toContain('state: "completed"');
    expect(dispatchSource).toContain("currentFlight.followerQueued && !currentFlight.retryUsed");
    expect(dispatchSource).toContain("dispatchAutomaticRefresh(refreshKey, true)");

    const controlStart = appSource.indexOf("function automaticRefreshControl");
    const controlEnd = appSource.indexOf("function dispatchAutomaticRefresh", controlStart);
    const controlSource = appSource.slice(controlStart, controlEnd);
    expect(controlSource).toContain("automaticRefreshFlightRef.current?.token === token");
    expect(controlSource).toContain("accountStateGuardRef.current.isCurrent(renderAccountStateVersion)");
    expect(controlSource).toContain("operation()");
  });

  it("owns generic action success, failure, and finalizers", () => {
    const actionStart = appSource.indexOf("async function runAction");
    const actionEnd = appSource.indexOf("// Appends the next audit page", actionStart);
    const actionSource = appSource.slice(actionStart, actionEnd);
    expect(actionSource).toContain("const actionToken = Symbol(name)");
    expect(actionSource).toContain("action: (control: RunActionControl) => Promise<void>");
    expect(actionSource).toContain("await runAccountOperation(() => action(control))");
    expect(actionSource).toContain("commit(operation)");
    expect(actionSource).toContain("if (!isOwner())");
    expect(actionSource).toContain('name.startsWith("certificates-") || name.startsWith("stripe-statements-")');
    expect(actionSource).toContain("runActionOwnersRef.current.get(ownershipDomain) === actionToken");
    expect(actionSource).toContain("&& isCurrent()");
    expect(actionSource).toContain("runActionOwnersRef.current.delete(ownershipDomain)");
    expect(actionSource).toContain("runActionBusyNamesRef.current.delete(ownershipDomain)");
    expect(actionSource).toContain('setBusy(Array.from(runActionBusyNamesRef.current.values()).at(-1) ?? "")');
    expect(actionSource).not.toContain("runActionBusyOwnerRef");

    const f960Start = appSource.indexOf("async function downloadF960");
    const f960End = appSource.indexOf("async function downloadContacts", f960Start);
    const f960Source = appSource.slice(f960Start, f960End);
    expect(f960Source).toContain("async (control) =>");
    expect(f960Source).toContain("control.commit(() =>");
    expect(f960Source.indexOf("control.commit(() =>")).toBeLessThan(
      f960Source.indexOf('setToast(format === "csv"')
    );

    expect(appSource).toContain("function commitRefreshState(control: RunActionControl | undefined");
    expect(appSource).toContain("return control.commit(operation)");
  });
});
