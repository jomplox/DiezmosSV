import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const appSource = readFileSync(resolve(import.meta.dirname, "../../src/client/App.tsx"), "utf8");
const credentialsPanelSource = readFileSync(resolve(import.meta.dirname, "../../src/client/credentialsPanel.tsx"), "utf8");
const documentsViewSource = readFileSync(resolve(import.meta.dirname, "../../src/client/documentsView.tsx"), "utf8");
const stylesSource = readFileSync(resolve(import.meta.dirname, "../../src/client/styles.css"), "utf8");
const fiscalCorrectionFocusSource = readFileSync(
  resolve(import.meta.dirname, "../../src/client/fiscalCorrectionFocus.ts"),
  "utf8"
);

describe("keyboard accessibility contract", () => {
  it("gives the toast a polite status live region that stays mounted", () => {
    expect(appSource).toContain('<div className="toast-region" role="status" aria-live="polite">');
    expect(appSource).toContain('<button className="toast" onClick={() => setNotice(null)}>');
  });

  it("wires useDialogDismiss into the four dialogs", () => {
    const dialogSource = appSource + credentialsPanelSource + documentsViewSource;
    const callSites = dialogSource.match(/useDialogDismiss\(dialogRef/g) ?? [];
    expect(callSites.length).toBeGreaterThanOrEqual(4);
    const occurrences = dialogSource.match(/useDialogDismiss\(/g) ?? [];
    expect(occurrences.length).toBeGreaterThanOrEqual(5);
  });

  it("gives the fiscal correction dialog modal semantics and keyboard dismissal", () => {
    const fiscalCorrectionSource = readFileSync(
      resolve(import.meta.dirname, "../../src/client/fiscalCorrectionDialog.tsx"),
      "utf8"
    );

    expect(fiscalCorrectionSource).toContain('role="dialog"');
    expect(fiscalCorrectionSource).toContain('aria-modal="true"');
    expect(fiscalCorrectionSource).toContain('aria-labelledby="fiscal-correction-title"');
    expect(fiscalCorrectionSource).toContain('event.key === "Escape"');
    expect(fiscalCorrectionFocusSource).toContain('event.key !== "Tab"');
    expect(fiscalCorrectionSource).toContain("previouslyFocusedRef");
    expect(fiscalCorrectionSource).toContain(
      "document.activeElement instanceof HTMLElement"
    );
    expect(fiscalCorrectionSource).toContain(
      "restoreFiscalCorrectionDialogFocus(previouslyFocusedRef.current)"
    );
    expect(fiscalCorrectionSource).toContain('document.addEventListener("focusin"');
    expect(fiscalCorrectionSource).toContain('from "./fiscalCorrectionFocus"');
    expect(fiscalCorrectionFocusSource).not.toMatch(/from ["'](?:react|lucide-react)["']/);
  });

  it("makes the email format toolbar a single tab stop with arrow-key navigation", () => {
    const toolbar = credentialsPanelSource.slice(
      credentialsPanelSource.indexOf('className="email-template-format-toolbar"'),
      credentialsPanelSource.indexOf('<textarea', credentialsPanelSource.indexOf('className="email-template-format-toolbar"'))
    );

    expect(toolbar).toContain('event.key !== "ArrowLeft" && event.key !== "ArrowRight"');
    expect(toolbar).toContain('moveFormatFocus(event.key === "ArrowRight" ? 1 : -1)');
    expect(toolbar.match(/tabIndex=\{activeFormatIndex === \d \? 0 : -1\}/g)).toHaveLength(4);
    // El foco no se roba al hacer clic: la selección del textarea debe sobrevivir al formateo.
    expect(toolbar.match(/onMouseDown=\{\(event\) => event\.preventDefault\(\)\}/g)).toHaveLength(4);
    // La flecha debe mover el índice activo y llevarse el foco con él: sin
    // cualquiera de las dos líneas el rotativo queda a medias.
    expect(credentialsPanelSource).toContain("const nextIndex = (activeFormatIndex + step + buttons.length) % buttons.length;");
    expect(credentialsPanelSource).toContain("setActiveFormatIndex(nextIndex);");
    expect(credentialsPanelSource).toContain("buttons[nextIndex].focus();");
  });

  it("labels the quick-DTE Monto input for screen readers", () => {
    expect(appSource).toContain('aria-label="Monto"');
  });

  it("labels the quick-DTE catalog select in Spanish usted copy", () => {
    expect(appSource).toContain('ariaLabel="Tipo de documento del donante"');
  });

  it("defines a global focus-visible ring after the outline reset", () => {
    const resetIndex = stylesSource.indexOf("outline: 0");
    const focusRingIndex = stylesSource.indexOf(
      "input:focus-visible, select:focus-visible, textarea:focus-visible, button:focus-visible"
    );
    expect(resetIndex).toBeGreaterThan(-1);
    expect(focusRingIndex).toBeGreaterThan(resetIndex);
    // The focus ring now tracks the white-label accent (var(--accent, …)) so it stays
    // legible against any church's brand color; the historical teal is the fallback.
    expect(stylesSource).toContain("outline: 2px solid var(--accent, #0f766e);");
    expect(stylesSource).toContain("outline-offset: 2px;");
  });
});
