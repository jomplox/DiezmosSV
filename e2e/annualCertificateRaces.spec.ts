import { expect, test, type Page, type Route } from "@playwright/test";

const ADMIN = {
  id: "certificate-race-admin",
  email: "certificate-race-admin@example.org",
  name: "Certificate Race Admin",
  role: "ADMIN"
};

type CertificateHandler = (route: Route, url: URL) => Promise<boolean>;

interface PageOptions {
  hasMore?: boolean;
  nextCursor?: string | null;
}

// One giving lane as Exportar shows it. The rules of sends, paging and search are the same in
// both, so every lane test runs once on each.
interface Lane {
  name: string;
  heading: string;
  previewPath: string;
  sendPath: string;
  donor(label: string, email?: string): Record<string, unknown>;
  preview(year: number, labels: string[], options?: PageOptions): Record<string, unknown>;
  sendResult(year: number, options?: PageOptions): Record<string, unknown>;
  sentTo(donorName: string): string;
  batchSent(year: number): string;
}

function emailFor(label: string): string {
  return `${label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}@example.org`;
}

function lane(
  words: Pick<Lane, "name" | "heading" | "previewPath" | "donor" | "sentTo" | "batchSent">,
  pageExtras: Record<string, unknown>
): Lane {
  const more = (options: PageOptions) => ({
    hasMore: options.hasMore ?? false,
    nextCursor: options.nextCursor ?? null
  });
  return {
    ...words,
    sendPath: `${words.previewPath}/send`,
    preview: (year, labels, options = {}) => ({
      year,
      ...pageExtras,
      donors: labels.map((label) => words.donor(label)),
      ...more(options)
    }),
    sendResult: (year, options = {}) => ({
      year,
      mode: "bulk",
      processed: 1,
      sent: 1,
      skipped: 0,
      failed: 0,
      review: 0,
      ...more(options)
    })
  };
}

const SALVADORAN = lane({
  name: "El Salvador",
  heading: "El Salvador — CDE",
  previewPath: "/api/certificates/annual",
  donor: (label, email = emailFor(label)) => ({
    groupKey: email,
    donorName: label,
    donorEmail: email,
    previousEmails: [],
    hasEmail: true,
    count: 1,
    totalLabel: "$1.00",
    hasTestEnvironment: false,
    dossierTooLarge: false
  }),
  sentTo: (donorName) => `Constancia 2026 enviada a ${donorName}.`,
  batchSent: (year) => `Constancias ${year}: 1 enviadas`
}, {});

const UNITED_STATES = lane({
  name: "EE. UU.",
  heading: "EE. UU. — Stripe",
  previewPath: "/api/statements/stripe/annual",
  donor: (label, email = emailFor(label)) => ({
    donorKey: email,
    donorName: label,
    donorEmail: email,
    hasEmail: true,
    count: 1,
    grossTotalLabel: "$10.00",
    refundedTotalLabel: "$0.00",
    netTotalLabel: "$10.00"
  }),
  sentTo: (donorName) => `Constancia de EE. UU. 2026 enviada a ${donorName}.`,
  batchSent: (year) => `Constancias de EE. UU. ${year}: 1 enviadas`
}, { livemode: false, timeZone: "America/New_York" });

const LANES = [SALVADORAN, UNITED_STATES];

function laneTest(name: string, body: (page: Page, lane: Lane) => Promise<void>): void {
  for (const each of LANES) {
    test(`${each.name}: ${name}`, async ({ page }) => body(page, each));
  }
}

function bundleDocument(label: "Old" | "New") {
  const isNew = label === "New";
  return {
    id: `${label.toLowerCase()}-bundle-document`,
    wompi_event_id: null,
    tipo_dte: "15",
    environment: isNew ? "01" : "00",
    codigo_generacion: isNew
      ? "22222222-2222-4222-8222-222222222222"
      : "11111111-1111-4111-8111-111111111111",
    numero_control: isNew ? "DTE-15-M001P001-000000000000222" : "DTE-15-M001P001-000000000000111",
    status: "ACCEPTED",
    plain_json: "{}",
    signed_jws: null,
    sello_recibido: null,
    mh_estado: "PROCESADO",
    mh_observaciones_json: "[]",
    donor_email: `${label.toLowerCase()}-bundle@example.org`,
    donor_name: `${label} bundle document`,
    amount_cents: isNew ? 222 : 111,
    issued_at: "2026-08-08T12:00:00.000Z",
    accepted_at: "2026-08-08T12:00:00.000Z",
    contingency_period_id: null,
    transmission_deferred_at: null,
    created_at: "2026-08-08T12:00:00.000Z",
    updated_at: "2026-08-08T12:00:00.000Z"
  };
}

function bundleBackup(label: "Old" | "New") {
  const isNew = label === "New";
  return {
    month: isNew ? "2025-02" : "2025-01",
    status: "archivado",
    exportedAt: "2026-08-08T12:00:00.000Z",
    totalRows: isNew ? 222 : 111,
    tables: []
  };
}

// The typed search rides the X-Search header, never the URL.
function searchQuery(route: Route): string | null {
  expect(new URL(route.request().url()).searchParams.has("q")).toBe(false);
  return new URLSearchParams(route.request().headers()["x-search"] ?? "").get("q");
}

// The continuation is a donor key, so the app sends it in a header, never in the URL.
function previewCursor(route: Route): string | null {
  const header = route.request().headers()["x-preview-after"];
  return header === undefined ? null : decodeURIComponent(header);
}

function deferred(): { promise: Promise<void>; release: () => void } {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

async function fulfillJson(route: Route, value: unknown, status = 200): Promise<void> {
  await route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(value)
  });
}

async function fulfillError(route: Route, message: string, status = 500): Promise<void> {
  await route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify({ error: message })
  });
}

async function installAdminApp(page: Page, handleCertificate: CertificateHandler): Promise<void> {
  await page.clock.setFixedTime(new Date("2026-08-08T12:00:00.000Z"));
  await page.addInitScript((admin) => {
    localStorage.setItem("diezmos_token", "certificate-race-token");
    localStorage.setItem("diezmos_user", JSON.stringify(admin));
  }, ADMIN);
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    if (await handleCertificate(route, url)) {
      return;
    }
    if (url.pathname === "/api/certificates/annual" && route.request().method() === "GET") {
      await fulfillJson(route, SALVADORAN.preview(Number(url.searchParams.get("year")), []));
      return;
    }
    if (url.pathname === "/api/statements/stripe/annual" && route.request().method() === "GET") {
      await fulfillJson(route, UNITED_STATES.preview(Number(url.searchParams.get("year")), []));
      return;
    }
    if (url.pathname === "/api/branding") {
      await fulfillJson(route, {});
      return;
    }
    if (url.pathname === "/api/documents") {
      await fulfillJson(route, { documents: [], hasMore: false, nextCursor: null, limit: 50 });
      return;
    }
    if (url.pathname === "/api/exports/f960") {
      await fulfillJson(route, { rows: [], rowCount: 0, amountTotal: "0.00" });
      return;
    }
    if (url.pathname === "/api/admin/backups") {
      await fulfillJson(route, { months: [] });
      return;
    }
    if (url.pathname === "/api/settings/emission-environment") {
      await fulfillJson(route, {
        emissionEnvironment: {
          environment: "00",
          allowedEnvironments: ["00"]
        }
      });
      return;
    }
    if (url.pathname === "/api/auth/logout") {
      await fulfillJson(route, {});
      return;
    }
    if (url.pathname === "/api/auth/bootstrap-status") {
      await fulfillJson(route, { bootstrapAvailable: false });
      return;
    }
    throw new Error(`Unhandled admin API request in certificate race test: ${url.pathname}`);
  });
  page.on("dialog", (dialog) => void dialog.accept());
  await page.goto("/admin");
  await page.getByRole("button", { name: "Exportar" }).click();
  await expect(lanePanel(page, SALVADORAN)).toBeVisible();
}

async function settleReact(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  }));
}

function lanePanel(page: Page, lane: Lane) {
  return page
    .getByRole("heading", { name: lane.heading })
    .locator("xpath=ancestor::section[1]");
}

function yearSelect(page: Page, lane: Lane) {
  return lanePanel(page, lane).locator("select").first();
}

function laneButton(page: Page, lane: Lane, name: string) {
  return lanePanel(page, lane).getByRole("button", { name });
}

function searchField(page: Page, lane: Lane) {
  return lanePanel(page, lane).getByPlaceholder("Buscar donante o correo", { exact: true });
}

async function nativeDoubleClick(page: Page, lane: Lane, accessibleName: string): Promise<void> {
  await laneButton(page, lane, accessibleName).evaluate((button) => {
    (button as HTMLButtonElement).click();
    (button as HTMLButtonElement).click();
  });
}

laneTest("ignores a delayed old-year bulk result and starts the new year without its cursor", async (page, lane) => {
  const oldBulk = deferred();
  let oldBulkRequestSeen = false;
  const newYearBodies: unknown[] = [];

  await installAdminApp(page, async (route, url) => {
    const request = route.request();
    if (url.pathname === lane.previewPath && request.method() === "GET") {
      const year = Number(url.searchParams.get("year"));
      await fulfillJson(route, lane.preview(year, [`Base ${year}`]));
      return true;
    }
    if (url.pathname === lane.sendPath && request.method() === "POST") {
      const year = Number(url.searchParams.get("year"));
      if (year === 2026) {
        oldBulkRequestSeen = true;
        await oldBulk.promise;
        await fulfillJson(route, lane.sendResult(2026, {
          hasMore: true,
          nextCursor: "old-2026@example.org"
        }));
      } else {
        newYearBodies.push(request.postDataJSON());
        await fulfillJson(route, lane.sendResult(year));
      }
      return true;
    }
    return false;
  });

  await expect(page.getByText("Base 2026")).toBeVisible();
  await laneButton(page, lane, "Enviar primera tanda").click();
  await expect.poll(() => oldBulkRequestSeen).toBe(true);

  await yearSelect(page, lane).selectOption("2025");
  await expect(page.getByText("Base 2025")).toBeVisible();
  oldBulk.release();

  await expect(laneButton(page, lane, "Enviar primera tanda")).toBeEnabled();
  await laneButton(page, lane, "Enviar primera tanda").click();
  await expect.poll(() => newYearBodies.length).toBe(1);
  expect(newYearBodies).toEqual([{}]);
});

laneTest("never appends a delayed old-year continuation after a year and search reset", async (page, lane) => {
  const oldPage = deferred();
  let oldPageRequestSeen = false;

  await installAdminApp(page, async (route, url) => {
    const request = route.request();
    if (url.pathname !== lane.previewPath || request.method() !== "GET") {
      return false;
    }
    const year = Number(url.searchParams.get("year"));
    const search = searchQuery(route) ?? "";
    const after = previewCursor(route);
    if (year === 2026 && after === "cursor-2026") {
      oldPageRequestSeen = true;
      await oldPage.promise;
      await fulfillJson(route, lane.preview(2026, ["Late 2026"]));
      return true;
    }
    if (year === 2026) {
      await fulfillJson(route, lane.preview(2026, ["Base 2026"], {
        hasMore: true,
        nextCursor: "cursor-2026"
      }));
      return true;
    }
    await fulfillJson(route, lane.preview(2025, [search ? "Search 2025" : "Base 2025"]));
    return true;
  });

  await expect(page.getByText("Base 2026")).toBeVisible();
  await page.getByRole("button", { name: "Ver más donantes" }).click();
  await expect.poll(() => oldPageRequestSeen).toBe(true);

  await yearSelect(page, lane).selectOption("2025");
  await searchField(page, lane).fill("nuevo");
  await expect(page.getByText("Search 2025")).toBeVisible();
  oldPage.release();

  await expect(laneButton(page, lane, "Enviar primera tanda")).toBeEnabled();
  expect(await page.getByText("Late 2026").count()).toBe(0);
  await expect(page.getByText("Search 2025")).toBeVisible();
});

laneTest("keeps the newest base preview when search responses finish out of order", async (page, lane) => {
  const oldSearch = deferred();
  let oldSearchRequestSeen = false;

  await installAdminApp(page, async (route, url) => {
    const request = route.request();
    if (url.pathname !== lane.previewPath || request.method() !== "GET") {
      return false;
    }
    const year = Number(url.searchParams.get("year"));
    const search = searchQuery(route) ?? "";
    if (search === "old") {
      oldSearchRequestSeen = true;
      await oldSearch.promise;
      await fulfillJson(route, lane.preview(year, ["Old search result"]));
      return true;
    }
    await fulfillJson(route, lane.preview(year, [search === "new" ? "New search result" : "Initial result"]));
    return true;
  });

  await expect(page.getByText("Initial result")).toBeVisible();
  const search = searchField(page, lane);
  await search.fill("old");
  await expect.poll(() => oldSearchRequestSeen).toBe(true);
  await search.fill("new");
  await expect(page.getByText("New search result")).toBeVisible();

  oldSearch.release();
  await settleReact(page);
  expect(await page.getByText("Old search result").count()).toBe(0);
  await expect(page.getByText("New search result")).toBeVisible();
});

laneTest("ignores a delayed per-row refresh after the preview year resets", async (page, lane) => {
  const oldRefresh = deferred();
  let initial2026Served = false;
  let oldRefreshRequestSeen = false;

  await installAdminApp(page, async (route, url) => {
    const request = route.request();
    if (url.pathname === lane.sendPath && request.method() === "POST") {
      await fulfillJson(route, { ...lane.sendResult(2026), mode: "single", hasMore: false, nextCursor: null });
      return true;
    }
    if (url.pathname !== lane.previewPath || request.method() !== "GET") {
      return false;
    }
    const year = Number(url.searchParams.get("year"));
    if (year === 2026 && initial2026Served) {
      oldRefreshRequestSeen = true;
      await oldRefresh.promise;
      await fulfillJson(route, lane.preview(2026, ["Refreshed 2026"]));
      return true;
    }
    if (year === 2026) {
      initial2026Served = true;
      await fulfillJson(route, lane.preview(2026, ["Send 2026"]));
      return true;
    }
    await fulfillJson(route, lane.preview(2025, ["Base 2025"]));
    return true;
  });

  const donorRow = page.getByRole("row", { name: /Send 2026/ });
  await expect(donorRow).toBeVisible();
  await donorRow.getByRole("button", { name: "Enviar" }).click();
  await expect.poll(() => oldRefreshRequestSeen).toBe(true);

  await yearSelect(page, lane).selectOption("2025");
  await expect(page.getByText("Base 2025")).toBeVisible();
  oldRefresh.release();
  await settleReact(page);

  expect(await page.getByText("Refreshed 2026").count()).toBe(0);
  await expect(page.getByText("Base 2025")).toBeVisible();
});

laneTest("invalidates the visible preview as soon as raw search changes and rejects a page released inside the debounce", async (page, lane) => {
  const oldPage = deferred();
  let oldPageRequestSeen = false;
  let oldPageCompleted = false;

  await installAdminApp(page, async (route, url) => {
    const request = route.request();
    if (url.pathname !== lane.previewPath || request.method() !== "GET") {
      return false;
    }
    const year = Number(url.searchParams.get("year"));
    const search = searchQuery(route) ?? "";
    const after = previewCursor(route);
    if (after === "raw-search-cursor") {
      oldPageRequestSeen = true;
      await oldPage.promise;
      await fulfillJson(route, lane.preview(year, ["Late raw page"]));
      oldPageCompleted = true;
      return true;
    }
    await fulfillJson(route, lane.preview(year, [search ? "Raw search result" : "Raw base result"], search ? {} : {
      hasMore: true,
      nextCursor: "raw-search-cursor"
    }));
    return true;
  });

  await expect(page.getByText("Raw base result")).toBeVisible();
  await page.getByRole("button", { name: "Ver más donantes" }).click();
  await expect.poll(() => oldPageRequestSeen).toBe(true);

  try {
    await searchField(page, lane).fill("nuevo");
    expect(await page.getByText("Raw base result").count()).toBe(0);

    oldPage.release();
    await expect.poll(() => oldPageCompleted).toBe(true);
    await settleReact(page);
    expect(await page.getByText("Late raw page").count()).toBe(0);
    await expect(page.getByText("Raw search result")).toBeVisible();
  } finally {
    oldPage.release();
  }
});

laneTest("keeps an old continuation stale when the year changes during the raw-search debounce", async (page, lane) => {
  const oldPage = deferred();
  let oldPageRequestSeen = false;
  const requests: Array<{ year: number; search: string; after: string | null }> = [];

  await installAdminApp(page, async (route, url) => {
    const request = route.request();
    if (url.pathname !== lane.previewPath || request.method() !== "GET") {
      return false;
    }
    const year = Number(url.searchParams.get("year"));
    const search = searchQuery(route) ?? "";
    const after = previewCursor(route);
    requests.push({ year, search, after });
    if (year === 2026 && after === "debounce-cursor") {
      oldPageRequestSeen = true;
      await oldPage.promise;
      await fulfillJson(route, lane.preview(2026, ["Late debounce page"]));
      return true;
    }
    if (year === 2026) {
      await fulfillJson(route, lane.preview(2026, ["Debounce base"], {
        hasMore: true,
        nextCursor: "debounce-cursor"
      }));
      return true;
    }
    await fulfillJson(route, lane.preview(year, [search ? "New year searched" : "New year base"]));
    return true;
  });

  await expect(page.getByText("Debounce base")).toBeVisible();
  await page.getByRole("button", { name: "Ver más donantes" }).click();
  await expect.poll(() => oldPageRequestSeen).toBe(true);

  try {
    await searchField(page, lane).fill("nuevo");
    await yearSelect(page, lane).selectOption("2025");
    oldPage.release();

    await expect(page.getByText("New year searched")).toBeVisible();
    expect(await page.getByText("Late debounce page").count()).toBe(0);
    expect(requests.some((entry) => entry.year === 2025 && entry.search === "nuevo" && entry.after === null)).toBe(true);
  } finally {
    oldPage.release();
  }
});

laneTest("suppresses a stale continuation HTTP error after a newer year succeeds", async (page, lane) => {
  const staleError = deferred();
  let staleRequestSeen = false;
  let staleRequestCompleted = false;

  await installAdminApp(page, async (route, url) => {
    const request = route.request();
    if (url.pathname !== lane.previewPath || request.method() !== "GET") {
      return false;
    }
    const year = Number(url.searchParams.get("year"));
    const after = previewCursor(route);
    if (year === 2026 && after === "stale-error-cursor") {
      staleRequestSeen = true;
      await staleError.promise;
      await fulfillError(route, "STALE CONTINUATION ERROR");
      staleRequestCompleted = true;
      return true;
    }
    await fulfillJson(route, lane.preview(year, [`Error base ${year}`], year === 2026 ? {
      hasMore: true,
      nextCursor: "stale-error-cursor"
    } : {}));
    return true;
  });

  await expect(page.getByText("Error base 2026")).toBeVisible();
  await page.getByRole("button", { name: "Ver más donantes" }).click();
  await expect.poll(() => staleRequestSeen).toBe(true);

  try {
    await yearSelect(page, lane).selectOption("2025");
    await expect(page.getByText("Error base 2025")).toBeVisible();
    staleError.release();
    await expect.poll(() => staleRequestCompleted).toBe(true);
    await settleReact(page);

    expect(await page.getByText("STALE CONTINUATION ERROR").count()).toBe(0);
    await expect(page.getByText("Error base 2025")).toBeVisible();
  } finally {
    staleError.release();
  }
});

laneTest("suppresses a stale bulk HTTP error but still surfaces the current generation error", async (page, lane) => {
  const staleBulk = deferred();
  let staleBulkSeen = false;
  let staleBulkCompleted = false;

  await installAdminApp(page, async (route, url) => {
    const request = route.request();
    if (url.pathname === lane.previewPath && request.method() === "GET") {
      const year = Number(url.searchParams.get("year"));
      await fulfillJson(route, lane.preview(year, [`Bulk error ${year}`]));
      return true;
    }
    if (url.pathname === lane.sendPath && request.method() === "POST") {
      const year = Number(url.searchParams.get("year"));
      if (year === 2026) {
        staleBulkSeen = true;
        await staleBulk.promise;
        await fulfillError(route, "STALE BULK ERROR");
        staleBulkCompleted = true;
      } else {
        await fulfillError(route, "CURRENT BULK ERROR");
      }
      return true;
    }
    return false;
  });

  await expect(page.getByText("Bulk error 2026")).toBeVisible();
  await laneButton(page, lane, "Enviar primera tanda").click();
  await expect.poll(() => staleBulkSeen).toBe(true);

  try {
    await yearSelect(page, lane).selectOption("2025");
    await expect(page.getByText("Bulk error 2025")).toBeVisible();
    staleBulk.release();
    await expect.poll(() => staleBulkCompleted).toBe(true);
    await expect(laneButton(page, lane, "Enviar primera tanda")).toBeEnabled();
    expect(await page.getByText("STALE BULK ERROR").count()).toBe(0);

    await laneButton(page, lane, "Enviar primera tanda").click();
    await expect(page.getByText("CURRENT BULK ERROR")).toBeVisible();
  } finally {
    staleBulk.release();
  }
});

laneTest("still surfaces a current continuation HTTP error and releases its control", async (page, lane) => {
  await installAdminApp(page, async (route, url) => {
    const request = route.request();
    if (url.pathname !== lane.previewPath || request.method() !== "GET") {
      return false;
    }
    const after = previewCursor(route);
    if (after === "current-error-cursor") {
      await fulfillError(route, "CURRENT CONTINUATION ERROR");
      return true;
    }
    await fulfillJson(route, lane.preview(Number(url.searchParams.get("year")), ["Current error base"], {
      hasMore: true,
      nextCursor: "current-error-cursor"
    }));
    return true;
  });

  await expect(page.getByText("Current error base")).toBeVisible();
  await page.getByRole("button", { name: "Ver más donantes" }).click();
  await expect(page.getByText("CURRENT CONTINUATION ERROR")).toBeVisible();
  await expect(page.getByRole("button", { name: "Ver más donantes" })).toBeEnabled();
});

laneTest("suppresses a stale base-preview HTTP error after a newer search succeeds", async (page, lane) => {
  const staleBase = deferred();
  let staleBaseSeen = false;
  let staleBaseCompleted = false;

  await installAdminApp(page, async (route, url) => {
    const request = route.request();
    if (url.pathname !== lane.previewPath || request.method() !== "GET") {
      return false;
    }
    const year = Number(url.searchParams.get("year"));
    const search = searchQuery(route) ?? "";
    if (search === "old") {
      staleBaseSeen = true;
      await staleBase.promise;
      await fulfillError(route, "STALE BASE ERROR");
      staleBaseCompleted = true;
      return true;
    }
    await fulfillJson(route, lane.preview(year, [search === "new" ? "New base success" : "Base before errors"]));
    return true;
  });

  await expect(page.getByText("Base before errors")).toBeVisible();
  const search = searchField(page, lane);
  await search.fill("old");
  await expect.poll(() => staleBaseSeen).toBe(true);
  await search.fill("new");
  await expect(page.getByText("New base success")).toBeVisible();

  try {
    staleBase.release();
    await expect.poll(() => staleBaseCompleted).toBe(true);
    await settleReact(page);
    expect(await page.getByText("STALE BASE ERROR").count()).toBe(0);
    await expect(page.getByText("New base success")).toBeVisible();
  } finally {
    staleBase.release();
  }
});

laneTest("still surfaces a current base-preview HTTP error", async (page, lane) => {
  await installAdminApp(page, async (route, url) => {
    const request = route.request();
    if (url.pathname !== lane.previewPath || request.method() !== "GET") {
      return false;
    }
    if (searchQuery(route) === "broken") {
      await fulfillError(route, "CURRENT BASE ERROR");
      return true;
    }
    await fulfillJson(route, lane.preview(Number(url.searchParams.get("year")), ["Base before current error"]));
    return true;
  });

  await expect(page.getByText("Base before current error")).toBeVisible();
  await searchField(page, lane).fill("broken");
  await expect(page.getByText("CURRENT BASE ERROR")).toBeVisible();
});

laneTest("suppresses a stale per-row refresh error but surfaces the current refresh error", async (page, lane) => {
  const staleRefresh = deferred();
  let staleRefreshSeen = false;
  let staleRefreshCompleted = false;
  const getCount = new Map<number, number>();

  await installAdminApp(page, async (route, url) => {
    const request = route.request();
    if (url.pathname === lane.sendPath && request.method() === "POST") {
      const year = Number(url.searchParams.get("year"));
      await fulfillJson(route, { ...lane.sendResult(year), mode: "single", hasMore: false, nextCursor: null });
      return true;
    }
    if (url.pathname !== lane.previewPath || request.method() !== "GET") {
      return false;
    }
    const year = Number(url.searchParams.get("year"));
    const count = (getCount.get(year) ?? 0) + 1;
    getCount.set(year, count);
    if (count === 1) {
      await fulfillJson(route, lane.preview(year, [`Row refresh ${year}`]));
      return true;
    }
    if (year === 2026) {
      staleRefreshSeen = true;
      await staleRefresh.promise;
      await fulfillError(route, "STALE ROW REFRESH ERROR");
      staleRefreshCompleted = true;
      return true;
    }
    await fulfillError(route, "CURRENT ROW REFRESH ERROR");
    return true;
  });

  await expect(page.getByText("Row refresh 2026")).toBeVisible();
  await page.getByRole("row", { name: /Row refresh 2026/ }).getByRole("button", { name: "Enviar" }).click();
  await expect.poll(() => staleRefreshSeen).toBe(true);

  try {
    await yearSelect(page, lane).selectOption("2025");
    await expect(page.getByText("Row refresh 2025")).toBeVisible();
    staleRefresh.release();
    await expect.poll(() => staleRefreshCompleted).toBe(true);
    await settleReact(page);
    expect(await page.getByText("STALE ROW REFRESH ERROR").count()).toBe(0);

    await page.getByRole("row", { name: /Row refresh 2025/ }).getByRole("button", { name: "Enviar" }).click();
    await expect(page.getByText("CURRENT ROW REFRESH ERROR")).toBeVisible();
  } finally {
    staleRefresh.release();
  }
});

laneTest("does not let a stale certificate finalizer re-enable a newer unresolved F960 CSV action", async (page, lane) => {
  const oldPage = deferred();
  const csv = deferred();
  let oldPageSeen = false;
  let csvSeen = false;

  await installAdminApp(page, async (route, url) => {
    const request = route.request();
    if (url.pathname === "/api/exports/f960.csv") {
      csvSeen = true;
      await csv.promise;
      await route.fulfill({
        status: 200,
        contentType: "text/csv",
        headers: { "Content-Disposition": "attachment; filename=f960.csv" },
        body: "fila\n"
      });
      return true;
    }
    if (url.pathname !== lane.previewPath || request.method() !== "GET") {
      return false;
    }
    const year = Number(url.searchParams.get("year"));
    const after = previewCursor(route);
    if (year === 2026 && after === "finalizer-cursor") {
      oldPageSeen = true;
      await oldPage.promise;
      await fulfillJson(route, lane.preview(2026, ["Old finalizer page"]));
      return true;
    }
    await fulfillJson(route, lane.preview(year, [`Finalizer base ${year}`], year === 2026 ? {
      hasMore: true,
      nextCursor: "finalizer-cursor"
    } : {}));
    return true;
  });

  await expect(page.getByText("Finalizer base 2026")).toBeVisible();
  await page.getByRole("button", { name: "Ver más donantes" }).click();
  await expect.poll(() => oldPageSeen).toBe(true);
  await yearSelect(page, lane).selectOption("2025");
  await expect(page.getByText("Finalizer base 2025")).toBeVisible();

  try {
    await page.getByRole("button", { name: "Descargar CSV" }).click();
    await expect.poll(() => csvSeen).toBe(true);
    await expect(page.getByRole("button", { name: "Preparando" })).toBeDisabled();

    oldPage.release();
    await settleReact(page);
    await expect(page.getByRole("button", { name: "Preparando" })).toBeDisabled();
  } finally {
    oldPage.release();
    csv.release();
  }

  await expect(page.getByRole("button", { name: "Descargar CSV" })).toBeEnabled();
});

laneTest("shows this lane and the rest of Exportar when the other lane's preview fails", async (page, lane) => {
  const other = LANES.find((candidate) => candidate !== lane)!;
  await installAdminApp(page, async (route, url) => {
    if (url.pathname === other.previewPath) {
      await fulfillError(route, "OTHER LANE ERROR");
      return true;
    }
    if (url.pathname === lane.previewPath) {
      await fulfillJson(route, lane.preview(2026, ["Surviving lane donor"]));
      return true;
    }
    if (url.pathname === "/api/admin/backups") {
      await fulfillJson(route, { months: [bundleBackup("New")] });
      return true;
    }
    return false;
  });

  await expect(page.getByText("OTHER LANE ERROR")).toBeVisible();
  await expect(page.getByText("Surviving lane donor")).toBeVisible();
  await expect(page.getByText("2025-02", { exact: true })).toBeVisible();
});

test("reports the Salvadoran failure when both previews fail", async ({ page }) => {
  await installAdminApp(page, async (route, url) => {
    const failing = LANES.find((candidate) => candidate.previewPath === url.pathname);
    if (!failing) return false;
    await fulfillError(route, `PREVIEW ERROR ${failing.name}`);
    return true;
  });

  await expect(page.getByRole("status")).toContainText("PREVIEW ERROR El Salvador");
});

laneTest("keeps a populated annual-send completion when the other lane refreshes and F960 runs", async (page, lane) => {
  const other = LANES.find((candidate) => candidate !== lane)!;
  const send = deferred();
  let sendSeen = false;
  let csvSeen = false;

  await installAdminApp(page, async (route, url) => {
    const request = route.request();
    if (url.pathname === lane.previewPath && request.method() === "GET") {
      await fulfillJson(route, lane.preview(Number(url.searchParams.get("year")), ["Sending lane donor"]));
      return true;
    }
    if (url.pathname === lane.sendPath && request.method() === "POST") {
      sendSeen = true;
      await send.promise;
      await fulfillJson(route, lane.sendResult(2026));
      return true;
    }
    if (url.pathname === "/api/exports/f960.csv") {
      csvSeen = true;
      await route.fulfill({
        status: 200,
        contentType: "text/csv",
        headers: { "Content-Disposition": "attachment; filename=f960.csv" },
        body: "fila\n"
      });
      return true;
    }
    if (url.pathname === other.previewPath && request.method() === "GET") {
      const year = Number(url.searchParams.get("year"));
      await fulfillJson(route, other.preview(year, [`Other lane ${year}`]));
      return true;
    }
    return false;
  });

  await expect(page.getByText("Sending lane donor")).toBeVisible();
  await laneButton(page, lane, "Enviar primera tanda").click();
  await expect.poll(() => sendSeen).toBe(true);

  try {
    await yearSelect(page, other).selectOption("2025");
    await expect(page.getByText("Other lane 2025")).toBeVisible();
    await page.getByRole("button", { name: "Descargar CSV" }).click();
    await expect.poll(() => csvSeen).toBe(true);
    await expect(page.getByRole("status")).toContainText("CSV F960 descargado");

    send.release();
    await expect(page.getByRole("status")).toContainText(lane.batchSent(2026));
    await expect(laneButton(page, lane, "Iniciar nuevo recorrido")).toBeVisible();
  } finally {
    send.release();
  }
});

laneTest("claims a bulk generation and cursor synchronously so two native clicks dispatch one POST", async (page, lane) => {
  const bulk = deferred();
  const bodies: unknown[] = [];
  const questions: string[] = [];
  page.on("dialog", (dialog) => questions.push(dialog.message()));

  await installAdminApp(page, async (route, url) => {
    const request = route.request();
    if (url.pathname === lane.sendPath && request.method() === "POST") {
      bodies.push(request.postDataJSON());
      await bulk.promise;
      await fulfillJson(route, lane.sendResult(2026));
      return true;
    }
    if (url.pathname === lane.previewPath && request.method() === "GET") {
      await fulfillJson(route, lane.preview(2026, ["Bulk claim donor"]));
      return true;
    }
    return false;
  });

  await expect(page.getByText("Bulk claim donor")).toBeVisible();
  try {
    await nativeDoubleClick(page, lane, "Enviar primera tanda");
    await expect.poll(() => bodies.length).toBeGreaterThanOrEqual(1);
    await settleReact(page);
    expect(bodies).toEqual([{}]);
    expect(questions).toHaveLength(1);
    await expect(laneButton(page, lane, "Enviando")).toBeDisabled();
  } finally {
    bulk.release();
  }
  await expect(laneButton(page, lane, "Iniciar nuevo recorrido")).toBeVisible();
});

laneTest("claims preview pagination synchronously so two native clicks dispatch one continuation GET", async (page, lane) => {
  const nextPage = deferred();
  const continuationUrls: string[] = [];

  await installAdminApp(page, async (route, url) => {
    const request = route.request();
    if (url.pathname !== lane.previewPath || request.method() !== "GET") {
      return false;
    }
    const after = previewCursor(route);
    if (after === "pagination-claim-cursor") {
      continuationUrls.push(url.toString());
      await nextPage.promise;
      await fulfillJson(route, lane.preview(2026, ["Pagination claimed page"]));
      return true;
    }
    await fulfillJson(route, lane.preview(2026, ["Pagination claim base"], {
      hasMore: true,
      nextCursor: "pagination-claim-cursor"
    }));
    return true;
  });

  await expect(page.getByText("Pagination claim base")).toBeVisible();
  try {
    await nativeDoubleClick(page, lane, "Ver más donantes");
    await expect.poll(() => continuationUrls.length).toBeGreaterThanOrEqual(1);
    await settleReact(page);
    expect(continuationUrls).toHaveLength(1);
    expect(new URL(continuationUrls[0]).search).toBe("?year=2026");
    await expect(laneButton(page, lane, "Cargando")).toBeDisabled();
  } finally {
    nextPage.release();
  }
  await expect(page.getByText("Pagination claimed page")).toBeVisible();
});

laneTest("claims a recipient synchronously so two native clicks dispatch one single-recipient POST", async (page, lane) => {
  const single = deferred();
  const bodies: unknown[] = [];
  const questions: string[] = [];
  page.on("dialog", (dialog) => questions.push(dialog.message()));

  await installAdminApp(page, async (route, url) => {
    const request = route.request();
    if (url.pathname === lane.sendPath && request.method() === "POST") {
      bodies.push(request.postDataJSON());
      await single.promise;
      await fulfillJson(route, { ...lane.sendResult(2026), mode: "single", hasMore: false, nextCursor: null });
      return true;
    }
    if (url.pathname === lane.previewPath && request.method() === "GET") {
      await fulfillJson(route, lane.preview(2026, ["Single claim donor"]));
      return true;
    }
    return false;
  });

  const row = page.getByRole("row", { name: /Single claim donor/ });
  await expect(row).toBeVisible();
  try {
    await row.getByRole("button", { name: "Enviar" }).evaluate((button) => {
      (button as HTMLButtonElement).click();
      (button as HTMLButtonElement).click();
    });
    await expect.poll(() => bodies.length).toBeGreaterThanOrEqual(1);
    await settleReact(page);
    expect(bodies).toEqual([{ donor: "single-claim-donor@example.org" }]);
    expect(questions).toHaveLength(1);
    await expect(row.getByRole("button", { name: "Enviando" })).toBeDisabled();
  } finally {
    single.release();
  }
  await expect(page.getByText("Single claim donor")).toBeVisible();
});

test("says what became of a U.S. single send that did not go out", async ({ page }) => {
  const unconfirmed = "No se pudo confirmar el envío de la constancia de EE. UU. 2026 a Outcome donor: el correo pudo haber llegado. " +
    "No la envíe por su cuenta; contacte a soporte.";
  const outcomes: Array<{ status?: number; answer: Record<string, unknown> | "none" | "cut short"; says: string }> = [
    {
      answer: { sent: 0, review: 1 },
      says: "Constancia de EE. UU. 2026 de Outcome donor en revisión: no se pudo confirmar el envío y el correo pudo haber llegado. " +
        "No la envíe por su cuenta; contacte a soporte."
    },
    {
      answer: { sent: 0, skipped: 1 },
      says: "Constancia de EE. UU. 2026 de Outcome donor omitida: ya enviada, con otro envío en curso o sin confirmar, " +
        "o con un fallo anterior sin reintento. El correo pudo haber llegado o no. " +
        "No la envíe por su cuenta; si el donante no la tiene, contacte a soporte."
    },
    { answer: { sent: 0, failed: 1 }, says: "No se pudo enviar la constancia a Outcome donor." },
    // The provider may have taken the e-mail before the Worker failed.
    { status: 500, answer: { error: "internal_error", message: "Ocurrió un error interno." }, says: unconfirmed },
    { status: 503, answer: {}, says: unconfirmed },
    { answer: "none", says: unconfirmed },
    { answer: "cut short", says: unconfirmed },
    // The Worker's own refusal comes before any e-mail.
    {
      status: 503,
      answer: { error: "stripe_annual_statement_unavailable", message: "Falta configurar la constancia de EE. UU." },
      says: "Falta configurar la constancia de EE. UU."
    }
  ];
  let sends = 0;
  await installAdminApp(page, async (route, url) => {
    const request = route.request();
    if (url.pathname === UNITED_STATES.sendPath && request.method() === "POST") {
      const { status, answer } = outcomes[sends++];
      if (answer === "none") await route.abort();
      else if (answer === "cut short") await route.fulfill({ contentType: "application/json", body: '{"mode":"single","se' });
      else if (status) await fulfillJson(route, answer, status);
      else await fulfillJson(route, { ...UNITED_STATES.sendResult(2026), mode: "single", ...answer });
      return true;
    }
    if (url.pathname === UNITED_STATES.previewPath && request.method() === "GET") {
      await fulfillJson(route, UNITED_STATES.preview(2026, ["Outcome donor"]));
      return true;
    }
    return false;
  });

  const send = page.getByRole("row", { name: /Outcome donor/ }).getByRole("button", { name: "Enviar" });
  for (const { says } of outcomes) {
    await send.click();
    await expect(page.getByRole("status")).toHaveText(says);
    await page.locator(".toast").click();
    await expect(page.locator(".toast")).toHaveCount(0, { timeout: 1000 });
  }
});

test("says after a U.S. batch that some e-mails may have arrived, and repeats a batch that was not confirmed", async ({ page }) => {
  const bodies: unknown[] = [];
  await installAdminApp(page, async (route, url) => {
    const request = route.request();
    if (url.pathname === UNITED_STATES.sendPath && request.method() === "POST") {
      bodies.push(request.postDataJSON());
      if (bodies.length === 2) await fulfillError(route, "internal_error");
      else await fulfillJson(route, { ...UNITED_STATES.sendResult(2026, { hasMore: true, nextCursor: "second-batch" }), sent: 0, ...(bodies.length === 1 ? { review: 1 } : { held: 1 }) });
      return true;
    }
    if (url.pathname === UNITED_STATES.previewPath && request.method() === "GET") {
      await fulfillJson(route, UNITED_STATES.preview(2026, ["Outcome donor"]));
      return true;
    }
    return false;
  });

  const notice = page.getByRole("status");
  await laneButton(page, UNITED_STATES, "Enviar primera tanda").click();
  await expect(notice).toHaveText(
    "Constancias de EE. UU. 2026: 0 enviadas, 0 omitidas, 0 fallidas, 1 en revisión. " +
    "Los correos en revisión, en curso o sin confirmar pudieron haber llegado: no los envíe por su cuenta; contacte a soporte."
  );
  await laneButton(page, UNITED_STATES, "Enviar siguiente tanda").click();
  await expect(notice).toHaveText(
    "No se pudo confirmar la tanda de EE. UU.: algunos correos pudieron haber llegado. " +
    "No los envíe por su cuenta. Repita la tanda: lo que ya salió no se vuelve a enviar."
  );
  await laneButton(page, UNITED_STATES, "Enviar siguiente tanda").click();
  await expect(notice).toHaveText(
    "Constancias de EE. UU. 2026: 0 enviadas, 0 omitidas, 1 con otro envío en curso o sin confirmar, 0 fallidas, 0 en revisión. " +
    "Los correos en revisión, en curso o sin confirmar pudieron haber llegado: no los envíe por su cuenta; contacte a soporte."
  );
  expect(bodies).toHaveLength(3);
  expect(bodies[2]).toEqual(bodies[1]);
});

laneTest("keeps bulk traversal independent from search and explicitly starts over without the old cursor", async (page, lane) => {
  const bodies: unknown[] = [];

  await installAdminApp(page, async (route, url) => {
    const request = route.request();
    if (url.pathname === lane.sendPath && request.method() === "POST") {
      const body = request.postDataJSON();
      bodies.push(body);
      await fulfillJson(route, lane.sendResult(2026, bodies.length === 1 ? {
        hasMore: true,
        nextCursor: "bulk-independent-cursor"
      } : {}));
      return true;
    }
    if (url.pathname === lane.previewPath && request.method() === "GET") {
      const search = searchQuery(route) ?? "";
      await fulfillJson(route, lane.preview(2026, [search ? "Independent search" : "Independent base"]));
      return true;
    }
    return false;
  });

  await expect(page.getByText("Independent base")).toBeVisible();
  await laneButton(page, lane, "Enviar primera tanda").click();
  await expect(laneButton(page, lane, "Enviar siguiente tanda")).toBeVisible();

  await searchField(page, lane).fill("nuevo");
  await expect(page.getByText("Independent search")).toBeVisible();
  await laneButton(page, lane, "Enviar siguiente tanda").click();
  await expect.poll(() => bodies.length).toBe(2);
  expect(bodies[1]).toEqual({ after: "bulk-independent-cursor" });

  await laneButton(page, lane, "Iniciar nuevo recorrido").click();
  await laneButton(page, lane, "Enviar primera tanda").click();
  await expect.poll(() => bodies.length).toBe(3);
  expect(bodies[2]).toEqual({});
});

laneTest("invalidates a pending certificate operation when the account resets", async (page, lane) => {
  const oldPage = deferred();
  let oldPageSeen = false;

  await installAdminApp(page, async (route, url) => {
    const request = route.request();
    if (url.pathname !== lane.previewPath || request.method() !== "GET") {
      return false;
    }
    const after = previewCursor(route);
    if (after === "logout-cursor") {
      oldPageSeen = true;
      await oldPage.promise;
      await fulfillError(route, "STALE LOGOUT ERROR");
      return true;
    }
    await fulfillJson(route, lane.preview(2026, ["Logout base"], {
      hasMore: true,
      nextCursor: "logout-cursor"
    }));
    return true;
  });

  await expect(page.getByText("Logout base")).toBeVisible();
  await page.getByRole("button", { name: "Ver más donantes" }).click();
  await expect.poll(() => oldPageSeen).toBe(true);

  try {
    await page.getByTitle("Cerrar sesión").click();
    await expect(page.getByRole("button", { name: "Continuar" })).toBeVisible();
    oldPage.release();
    await settleReact(page);
    expect(await page.getByText("STALE LOGOUT ERROR").count()).toBe(0);
    await expect(page.getByRole("button", { name: "Continuar" })).toBeVisible();
  } finally {
    oldPage.release();
  }
});

laneTest("refreshes a settled search revision when raw input returns to the same trimmed value", async (page, lane) => {
  const previewGets: Array<{ year: string | null; search: string | null; hasSearch: boolean }> = [];

  await installAdminApp(page, async (route, url) => {
    const request = route.request();
    if (url.pathname !== lane.previewPath || request.method() !== "GET") {
      return false;
    }
    previewGets.push({
      year: url.searchParams.get("year"),
      search: searchQuery(route),
      hasSearch: searchQuery(route) !== null
    });
    await fulfillJson(route, lane.preview(Number(url.searchParams.get("year")), ["Restored settled search"]));
    return true;
  });

  await expect(page.getByText("Restored settled search")).toBeVisible();
  expect(previewGets).toEqual([{ year: "2026", search: null, hasSearch: false }]);
  const search = searchField(page, lane);

  await search.fill("temporary");
  expect(await page.getByText("Restored settled search").count()).toBe(0);
  await search.fill("");
  await expect.poll(() => previewGets.length).toBe(2);
  expect(previewGets[1]).toEqual({ year: "2026", search: null, hasSearch: false });
  await expect(page.getByText("Restored settled search")).toBeVisible();

  await search.fill("   ");
  expect(await page.getByText("Restored settled search").count()).toBe(0);
  await expect.poll(() => previewGets.length).toBe(3);
  expect(previewGets[2]).toEqual({ year: "2026", search: null, hasSearch: false });
  await expect(page.getByText("Restored settled search")).toBeVisible();
});

test("keeps a newer F960 failure authoritative when an older CSV succeeds later", async ({ page }) => {
  const csv = deferred();
  let csvSeen = false;
  let csvCompleted = false;

  await installAdminApp(page, async (route, url) => {
    if (url.pathname === "/api/exports/f960.csv") {
      csvSeen = true;
      await csv.promise;
      await route.fulfill({
        status: 200,
        contentType: "text/csv",
        headers: { "Content-Disposition": "attachment; filename=f960.csv" },
        body: "fila\n"
      });
      csvCompleted = true;
      return true;
    }
    if (url.pathname === "/api/exports/f960.xlsx") {
      await fulfillError(route, "CURRENT XLSX ERROR");
      return true;
    }
    if (url.pathname === "/api/certificates/annual") {
      await fulfillJson(route, SALVADORAN.preview(2026, ["F960 ownership donor"]));
      return true;
    }
    return false;
  });

  await expect(page.getByText("F960 ownership donor")).toBeVisible();
  try {
    await page.getByRole("button", { name: "Descargar CSV" }).click();
    await expect.poll(() => csvSeen).toBe(true);
    await page.getByRole("button", { name: "XLSX de inspección" }).click();
    await expect(page.getByText("CURRENT XLSX ERROR")).toBeVisible();

    csv.release();
    await expect.poll(() => csvCompleted).toBe(true);
    await settleReact(page);
    await expect(page.getByText("CURRENT XLSX ERROR")).toBeVisible();
    expect(await page.getByText("CSV F960 descargado").count()).toBe(0);
  } finally {
    csv.release();
  }
});

laneTest("serializes distinct recipient sends and permits the next row after the first settles", async (page, lane) => {
  const alpha = deferred();
  let alphaSeen = false;
  const bodies: unknown[] = [];
  const twoDonors = {
    ...lane.preview(2026, []),
    donors: [
      lane.donor("Alpha donor", "alpha@example.org"),
      lane.donor("Beta donor", "beta@example.org")
    ]
  };

  await installAdminApp(page, async (route, url) => {
    const request = route.request();
    if (url.pathname === lane.sendPath && request.method() === "POST") {
      const body = request.postDataJSON();
      bodies.push(body);
      if (body.donor === "alpha@example.org") {
        alphaSeen = true;
        await alpha.promise;
      }
      await fulfillJson(route, { ...lane.sendResult(2026), mode: "single", hasMore: false, nextCursor: null });
      return true;
    }
    if (url.pathname === lane.previewPath && request.method() === "GET") {
      await fulfillJson(route, twoDonors);
      return true;
    }
    return false;
  });

  await expect(page.getByText("Alpha donor")).toBeVisible();
  await expect(page.getByText("Beta donor")).toBeVisible();
  try {
    await page.locator(".certificate-table tbody button").evaluateAll((buttons) => {
      (buttons[0] as HTMLButtonElement).click();
      (buttons[1] as HTMLButtonElement).click();
    });
    await expect.poll(() => alphaSeen).toBe(true);
    await settleReact(page);
    expect(bodies).toEqual([{ donor: "alpha@example.org" }]);
    await expect(page.getByRole("row", { name: /Beta donor/ }).getByRole("button", { name: "Enviar" })).toBeDisabled();

    alpha.release();
    await expect(page.getByText(lane.sentTo("Alpha donor"))).toBeVisible();
    await expect(page.getByRole("row", { name: /Beta donor/ }).getByRole("button", { name: "Enviar" })).toBeEnabled();
    expect(bodies).toEqual([{ donor: "alpha@example.org" }]);

    await page.getByRole("row", { name: /Beta donor/ }).getByRole("button", { name: "Enviar" }).click();
    await expect.poll(() => bodies.length).toBe(2);
    expect(bodies).toEqual([
      { donor: "alpha@example.org" },
      { donor: "beta@example.org" }
    ]);
    await expect(page.getByText(lane.sentTo("Beta donor"))).toBeVisible();
  } finally {
    alpha.release();
  }
});

laneTest("coalesces a settled-equality search with an immediate year refresh", async (page, lane) => {
  const refreshBundlePaths = [
    "/api/documents",
    "/api/exports/f960",
    "/api/admin/backups",
    "/api/settings/emission-environment"
  ];
  const previewGets: Array<{ year: string | null; search: string | null }> = [];
  const bundleCounts = new Map<string, number>();
  let capture = false;

  const resetCapture = () => {
    previewGets.length = 0;
    bundleCounts.clear();
  };

  const expectSingleRefreshBundle = () => {
    expect(previewGets).toHaveLength(1);
    for (const path of refreshBundlePaths) {
      expect(bundleCounts.get(path), path).toBe(1);
    }
  };

  await installAdminApp(page, async (route, url) => {
    const request = route.request();
    if (capture && refreshBundlePaths.includes(url.pathname)) {
      bundleCounts.set(url.pathname, (bundleCounts.get(url.pathname) ?? 0) + 1);
    }
    if (url.pathname !== lane.previewPath || request.method() !== "GET") {
      return false;
    }
    const year = url.searchParams.get("year");
    const search = searchQuery(route);
    if (capture) {
      previewGets.push({ year, search });
    }
    await fulfillJson(route, lane.preview(Number(year), [`Coalesced ${year} ${search ?? "base"}`]));
    return true;
  });

  const search = searchField(page, lane);
  await search.fill("A");
  await expect(page.getByText("Coalesced 2026 A")).toBeVisible();
  capture = true;

  resetCapture();
  await search.fill("B");
  await search.fill("A");
  await expect(page.getByText("Coalesced 2026 A")).toBeVisible();
  await page.waitForTimeout(550);
  expect(previewGets).toEqual([{ year: "2026", search: "A" }]);
  expectSingleRefreshBundle();

  resetCapture();
  await search.fill("  A  ");
  await expect(page.getByText("Coalesced 2026 A")).toBeVisible();
  await page.waitForTimeout(550);
  expect(previewGets).toEqual([{ year: "2026", search: "A" }]);
  expectSingleRefreshBundle();

  resetCapture();
  await search.fill("B");
  await search.fill("A");
  await yearSelect(page, lane).selectOption("2025");
  await expect(page.getByText("Coalesced 2025 A")).toBeVisible();
  await page.waitForTimeout(550);

  expect(previewGets).toEqual([{ year: "2025", search: "A" }]);
  expectSingleRefreshBundle();
});

laneTest("retries the settled year refresh after its current bundle fails", async (page, lane) => {
  const refreshBundlePaths = [
    "/api/documents",
    "/api/exports/f960",
    "/api/admin/backups",
    "/api/settings/emission-environment"
  ];
  const bundleCounts = new Map<string, number>();
  const delayedLeader = deferred();
  let finalPreviewGets = 0;
  let delayedLeaderSeen = false;
  let capture = false;

  await installAdminApp(page, async (route, url) => {
    const request = route.request();
    if (capture && refreshBundlePaths.includes(url.pathname)) {
      bundleCounts.set(url.pathname, (bundleCounts.get(url.pathname) ?? 0) + 1);
    }
    if (url.pathname !== lane.previewPath || request.method() !== "GET") {
      return false;
    }
    const year = url.searchParams.get("year");
    const search = searchQuery(route);
    if (capture && year === "2025" && search === "A") {
      finalPreviewGets += 1;
      if (finalPreviewGets === 1) {
        delayedLeaderSeen = true;
        await delayedLeader.promise;
        await fulfillError(route, "TRANSIENT SETTLED REFRESH ERROR");
        return true;
      }
    }
    await fulfillJson(route, lane.preview(Number(year), [`Retried ${year} ${search ?? "base"}`]));
    return true;
  });

  const search = searchField(page, lane);
  await search.fill("A");
  await expect(page.getByText("Retried 2026 A")).toBeVisible();
  capture = true;

  await search.fill("B");
  await search.fill("A");
  await yearSelect(page, lane).selectOption("2025");
  await expect.poll(() => delayedLeaderSeen).toBe(true);
  await page.waitForTimeout(550);

  try {
    delayedLeader.release();
    await expect(page.getByText("TRANSIENT SETTLED REFRESH ERROR")).toBeVisible();
    await expect(page.getByText("Retried 2025 A")).toBeVisible();

    expect(finalPreviewGets).toBe(2);
    for (const path of refreshBundlePaths) {
      expect(bundleCounts.get(path), path).toBe(2);
    }
    await page.waitForTimeout(550);
    expect(finalPreviewGets).toBe(2);
  } finally {
    delayedLeader.release();
  }
});

laneTest("discards a queued identical follower when its pending leader succeeds", async (page, lane) => {
  const refreshBundlePaths = [
    "/api/documents",
    "/api/exports/f960",
    "/api/admin/backups",
    "/api/settings/emission-environment"
  ];
  const pendingLeader = deferred();
  const bundleCounts = new Map<string, number>();
  let finalPreviewGets = 0;
  let pendingLeaderSeen = false;
  let capture = false;

  await installAdminApp(page, async (route, url) => {
    const request = route.request();
    if (capture && refreshBundlePaths.includes(url.pathname)) {
      bundleCounts.set(url.pathname, (bundleCounts.get(url.pathname) ?? 0) + 1);
    }
    if (url.pathname !== lane.previewPath || request.method() !== "GET") {
      return false;
    }
    const year = url.searchParams.get("year");
    const search = searchQuery(route);
    if (capture && year === "2025" && search === "A") {
      finalPreviewGets += 1;
      pendingLeaderSeen = true;
      await pendingLeader.promise;
    }
    await fulfillJson(route, lane.preview(Number(year), [`Pending success ${year} ${search ?? "base"}`]));
    return true;
  });

  const search = searchField(page, lane);
  await search.fill("A");
  await expect(page.getByText("Pending success 2026 A")).toBeVisible();
  capture = true;

  await search.fill("B");
  await search.fill("A");
  await yearSelect(page, lane).selectOption("2025");
  await expect.poll(() => pendingLeaderSeen).toBe(true);
  await page.waitForTimeout(550);
  expect(finalPreviewGets).toBe(1);

  try {
    pendingLeader.release();
    await expect(page.getByText("Pending success 2025 A")).toBeVisible();
    await page.waitForTimeout(550);
    expect(finalPreviewGets).toBe(1);
    for (const path of refreshBundlePaths) {
      expect(bundleCounts.get(path), path).toBe(1);
    }
  } finally {
    pendingLeader.release();
  }
});

laneTest("stops after one queued retry failure and surfaces the current error", async (page, lane) => {
  const delayedLeader = deferred();
  const delayedRetry = deferred();
  let finalPreviewGets = 0;
  let delayedLeaderSeen = false;
  let delayedRetrySeen = false;
  let capture = false;

  await installAdminApp(page, async (route, url) => {
    const request = route.request();
    if (url.pathname !== lane.previewPath || request.method() !== "GET") {
      return false;
    }
    const year = url.searchParams.get("year");
    const search = searchQuery(route);
    if (capture && year === "2025" && search === "A") {
      finalPreviewGets += 1;
      if (finalPreviewGets === 1) {
        delayedLeaderSeen = true;
        await delayedLeader.promise;
        await fulfillError(route, "DELAYED LEADER ERROR");
        return true;
      }
      if (finalPreviewGets === 2) {
        delayedRetrySeen = true;
        await delayedRetry.promise;
        await fulfillError(route, "CURRENT QUEUED RETRY ERROR");
        return true;
      }
    }
    await fulfillJson(route, lane.preview(Number(year), [`Unexpected retry ${finalPreviewGets}`]));
    return true;
  });

  const search = searchField(page, lane);
  await search.fill("A");
  await expect(page.getByText("Unexpected retry 0")).toBeVisible();
  capture = true;

  await search.fill("B");
  await search.fill("A");
  await yearSelect(page, lane).selectOption("2025");
  await expect.poll(() => delayedLeaderSeen).toBe(true);
  await page.waitForTimeout(550);

  try {
    delayedLeader.release();
    await expect(page.getByText("DELAYED LEADER ERROR")).toBeVisible();
    await expect.poll(() => delayedRetrySeen).toBe(true);
    delayedRetry.release();
    await expect(page.getByText("CURRENT QUEUED RETRY ERROR")).toBeVisible();
    await page.waitForTimeout(550);
    expect(finalPreviewGets).toBe(2);
  } finally {
    delayedLeader.release();
    delayedRetry.release();
  }
});

laneTest("keeps every newer export bundle value when an older certificate finishes last", async (page, lane) => {
  const oldCertificate = deferred();
  const bundleCalls = new Map<string, number>();
  const certificateSearches: string[] = [];
  let oldCertificateSeen = false;
  let oldCertificateCompleted = false;
  let capture = false;

  function nextBundleLabel(path: string): "Old" | "New" {
    const call = (bundleCalls.get(path) ?? 0) + 1;
    bundleCalls.set(path, call);
    return call === 1 ? "Old" : "New";
  }

  await installAdminApp(page, async (route, url) => {
    const request = route.request();
    if (url.pathname.startsWith("/api/documents/") && request.method() === "GET") {
      await fulfillJson(route, { audit: [], donorDataVerified: false });
      return true;
    }
    if (url.pathname === lane.previewPath && request.method() === "GET") {
      const search = searchQuery(route) ?? "";
      if (capture) certificateSearches.push(search);
      if (search === "old") {
        oldCertificateSeen = true;
        await oldCertificate.promise;
        await fulfillJson(route, lane.preview(2026, ["Old bundle certificate"]));
        oldCertificateCompleted = true;
        return true;
      }
      await fulfillJson(route, lane.preview(2026, [search === "new" ? "New bundle certificate" : "Initial bundle certificate"]));
      return true;
    }
    if (!capture || request.method() !== "GET") {
      return false;
    }
    if (url.pathname === "/api/documents") {
      const label = nextBundleLabel(url.pathname);
      await fulfillJson(route, { documents: [bundleDocument(label)], hasMore: false, nextCursor: null, limit: 50 });
      return true;
    }
    if (url.pathname === "/api/exports/f960") {
      const label = nextBundleLabel(url.pathname);
      await fulfillJson(route, {
        rows: [],
        rowCount: label === "New" ? 222 : 111,
        amountTotal: label === "New" ? "2.22" : "1.11"
      });
      return true;
    }
    if (url.pathname === "/api/admin/backups") {
      const label = nextBundleLabel(url.pathname);
      await fulfillJson(route, { months: [bundleBackup(label)] });
      return true;
    }
    if (url.pathname === "/api/settings/emission-environment") {
      const label = nextBundleLabel(url.pathname);
      const environment = label === "New" ? "01" : "00";
      await fulfillJson(route, {
        emissionEnvironment: {
          environment,
          source: "setting",
          appEnv: "test",
          locked: true,
          allowedEnvironments: [environment]
        }
      });
      return true;
    }
    return false;
  });

  await expect(page.getByText("Initial bundle certificate")).toBeVisible();
  capture = true;
  const search = searchField(page, lane);
  await search.fill("old");
  await expect.poll(() => oldCertificateSeen).toBe(true);
  await search.fill("new");
  await expect(page.getByText("New bundle certificate")).toBeVisible();

  const f960Panel = page.getByRole("heading", { name: "F960" }).locator("xpath=ancestor::section[1]");
  await expect(f960Panel.locator(".export-summary")).toContainText("222");
  await expect(f960Panel.locator(".export-summary")).toContainText("$2.22");
  await expect(page.getByText("2025-02", { exact: true })).toBeVisible();
  await expect(page.getByText("Se exportan los contactos del ambiente activo (Producción).", { exact: true })).toBeVisible();

  try {
    oldCertificate.release();
    await expect.poll(() => oldCertificateCompleted).toBe(true);
    await settleReact(page);

    expect(certificateSearches).toEqual(["old", "new"]);
    await expect(page.getByText("New bundle certificate")).toBeVisible();
    expect(await page.getByText("Old bundle certificate").count()).toBe(0);
    await expect(f960Panel.locator(".export-summary")).toContainText("222");
    await expect(f960Panel.locator(".export-summary")).toContainText("$2.22");
    await expect(page.getByText("2025-02", { exact: true })).toBeVisible();
    expect(await page.getByText("2025-01", { exact: true }).count()).toBe(0);
    await expect(page.getByText("Se exportan los contactos del ambiente activo (Producción).", { exact: true })).toBeVisible();
  } finally {
    oldCertificate.release();
  }
});

test("keeps the newer document page when an older automatic document request finishes last", async ({ page }) => {
  const oldDocuments = deferred();
  const oldCertificate = deferred();
  const navigationDocuments = deferred();
  let capturedDocumentCalls = 0;
  let oldDocumentsSeen = false;
  let oldDocumentsCompleted = false;
  let navigationDocumentsSeen = false;
  let capture = false;

  await installAdminApp(page, async (route, url) => {
    const request = route.request();
    if (url.pathname.startsWith("/api/documents/") && request.method() === "GET") {
      await fulfillJson(route, { audit: [], donorDataVerified: false });
      return true;
    }
    if (capture && url.pathname === "/api/documents" && request.method() === "GET") {
      capturedDocumentCalls += 1;
      if (capturedDocumentCalls === 1) {
        oldDocumentsSeen = true;
        await oldDocuments.promise;
        await fulfillJson(route, { documents: [bundleDocument("Old")], hasMore: false, nextCursor: null, limit: 50 });
        oldDocumentsCompleted = true;
        return true;
      }
      if (capturedDocumentCalls >= 3) {
        navigationDocumentsSeen = true;
        await navigationDocuments.promise;
      }
      await fulfillJson(route, { documents: [bundleDocument("New")], hasMore: false, nextCursor: null, limit: 50 });
      return true;
    }
    if (url.pathname === "/api/certificates/annual" && request.method() === "GET") {
      const search = searchQuery(route) ?? "";
      if (search === "old") {
        await oldCertificate.promise;
      }
      await fulfillJson(route, SALVADORAN.preview(2026, [search === "new" ? "New document preview" : "Initial document preview"]));
      return true;
    }
    return false;
  });

  await expect(page.getByText("Initial document preview")).toBeVisible();
  capture = true;
  const search = searchField(page, SALVADORAN);
  await search.fill("old");
  await expect.poll(() => oldDocumentsSeen).toBe(true);
  await search.fill("new");
  await expect(page.getByText("New document preview")).toBeVisible();

  try {
    oldDocuments.release();
    await expect.poll(() => oldDocumentsCompleted).toBe(true);
    await settleReact(page);
    await page.getByRole("button", { name: "Documentos" }).click();
    await expect.poll(() => navigationDocumentsSeen).toBe(true);
    const documentTable = page.locator(".document-layout table");
    await expect(documentTable.getByText("New bundle document")).toBeVisible();
    expect(await documentTable.getByText("Old bundle document").count()).toBe(0);
  } finally {
    oldDocuments.release();
    oldCertificate.release();
    navigationDocuments.release();
  }
});
