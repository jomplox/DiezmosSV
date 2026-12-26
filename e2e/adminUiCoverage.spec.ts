import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import { DOCUMENT_ACTION_STATES } from "../test/documentActionStates";

const OWNER = {
  id: "ui-coverage-owner",
  email: "owner@example.org",
  name: "Propietario Ejemplo",
  role: "OWNER"
};

interface AdminUiHarness {
  createdUsers: Array<Record<string, unknown>>;
  f960Downloads: URL[];
  unhandledApiRequests: string[];
}

type AdminUiHandler = (route: Route, url: URL) => Promise<boolean>;

async function fulfillJson(route: Route, value: unknown, status = 200): Promise<void> {
  await route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(value)
  });
}

async function installOwnerAdmin(page: Page, handleApi?: AdminUiHandler): Promise<AdminUiHarness> {
  const harness: AdminUiHarness = {
    createdUsers: [],
    f960Downloads: [],
    unhandledApiRequests: []
  };

  await page.clock.setFixedTime(new Date("2026-08-09T16:00:00.000Z"));
  await page.addInitScript((owner) => {
    localStorage.setItem("diezmos_token", "ui-coverage-token");
    localStorage.setItem("diezmos_user", JSON.stringify(owner));
  }, OWNER);

  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());

    if (await handleApi?.(route, url)) return;

    if (url.pathname === "/api/branding") {
      await fulfillJson(route, {
        displayName: "MISION EXAMPLEORGANIZATION",
        accentColor: "#0f766e",
        supportEmail: "soporte@example.org",
        logoVersion: null,
        donorLogoVersion: null
      });
      return;
    }
    if (url.pathname === "/api/documents") {
      await fulfillJson(route, { documents: [], hasMore: false, nextCursor: null, limit: 50 });
      return;
    }
    if (url.pathname === "/api/wompi-events/issuance-failures") {
      await fulfillJson(route, { failures: [] });
      return;
    }
    if (url.pathname === "/api/audit") {
      await fulfillJson(route, { audit: [], nextCursor: null });
      return;
    }
    if (url.pathname === "/api/users") {
      if (request.method() === "POST") {
        const body = request.postDataJSON() as Record<string, unknown>;
        harness.createdUsers.push(body);
        await fulfillJson(route, {
          user: {
            id: `created-${harness.createdUsers.length}`,
            ...body,
            disabled_at: null,
            created_at: "2026-08-09T16:00:00.000Z",
            updated_at: "2026-08-09T16:00:00.000Z"
          }
        }, 201);
        return;
      }
      await fulfillJson(route, {
        users: [{
          ...OWNER,
          disabled_at: null,
          created_at: "2026-08-09T16:00:00.000Z",
          updated_at: "2026-08-09T16:00:00.000Z"
        }]
      });
      return;
    }
    if (url.pathname === "/api/settings/emission-environment") {
      await fulfillJson(route, {
        emissionEnvironment: {
          environment: "00",
          source: "deployment_default",
          appEnv: "staging",
          locked: true,
          allowedEnvironments: ["00"]
        }
      });
      return;
    }
    if (url.pathname === "/api/donors") {
      await fulfillJson(route, { donors: [], total: 0, limit: 25, offset: 0, hasMore: false });
      return;
    }
    if (url.pathname === "/api/analytics") {
      // As the worker answers for a period without donations: every field, hasData false.
      await fulfillJson(route, {
        analytics: { ...analyticsWithData(), range: { from: "2026-08-01", to: "2026-08-09" }, hasData: false }
      });
      return;
    }
    if (url.pathname === "/api/exports/f960") {
      await fulfillJson(route, { rows: [], rowCount: 0, amountTotal: "0.00" });
      return;
    }
    if (url.pathname === "/api/exports/f960.csv" || url.pathname === "/api/exports/f960.xlsx") {
      harness.f960Downloads.push(url);
      await route.fulfill({
        status: 200,
        body: "read-only export fixture",
        headers: {
          "Content-Type": url.pathname.endsWith(".csv") ? "text/csv" : "application/octet-stream",
          "Content-Disposition": `attachment; filename="fixture.${url.pathname.endsWith(".csv") ? "csv" : "xlsx"}"`
        }
      });
      return;
    }
    if (url.pathname === "/api/certificates/annual") {
      await fulfillJson(route, {
        year: Number(url.searchParams.get("year") ?? 2026),
        donors: [],
        hasMore: false,
        nextCursor: null
      });
      return;
    }
    if (url.pathname === "/api/statements/stripe/annual" && request.method() === "GET") {
      await fulfillJson(route, {
        year: Number(url.searchParams.get("year") ?? 2026),
        livemode: false,
        timeZone: "America/New_York",
        donors: [],
        hasMore: false,
        nextCursor: null
      });
      return;
    }
    if (url.pathname === "/api/donations") {
      await fulfillJson(route, { donations: [], hasMore: false, nextCursor: null, limit: 50 });
      return;
    }
    if (url.pathname === "/api/admin/backups") {
      await fulfillJson(route, { months: [] });
      return;
    }
    if (url.pathname === "/api/credentials") {
      await fulfillJson(route, {
        credentials: {
          target: {
            appEnv: "staging",
            scriptName: "staging-worker",
            writerConfigured: false,
            writerMissing: ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"]
          },
          groups: {},
          certificateExpiresAt: null,
          stripeOperational: {
            appEnv: "staging",
            mode: "Pruebas",
            mockMode: false,
            localProxyConfigured: false
          }
        }
      });
      return;
    }
    if (url.pathname === "/api/settings/stripe/acknowledgments") {
      await fulfillJson(route, { acknowledgments: [] });
      return;
    }
    if (url.pathname === "/api/settings/stripe" && request.method() === "GET") {
      await fulfillJson(route, {
        stripe: {
          credentials: { label: "Stripe EE. UU.", ready: false, items: [] },
          operational: {
            appEnv: "staging",
            mode: "Pruebas",
            mockMode: false,
            localProxyConfigured: false
          },
          webhookHealth: { state: "none", label: "Sin eventos recibidos" }
        }
      });
      return;
    }
    if (url.pathname === "/api/settings/email-templates") {
      await fulfillJson(route, { emailTemplates: { definitions: [], placeholders: [], templates: {} } });
      return;
    }
    if (url.pathname === "/api/settings/email-sender") {
      await fulfillJson(route, {
        emailSender: {
          senderName: "MISION EXAMPLEORGANIZATION",
          senderAddress: "envios@example.org",
          replyToAddress: "soporte@example.org"
        }
      });
      return;
    }
    if (url.pathname === "/api/settings/wompi-notifications") {
      await fulfillJson(route, {
        wompiNotifications: {
          emailsNotificacion: "",
          telefonosNotificacion: "",
          notificarTransaccionCliente: false
        }
      });
      return;
    }
    if (url.pathname === "/api/settings/alert-email") {
      await fulfillJson(route, { alertEmail: "" });
      return;
    }

    harness.unhandledApiRequests.push(`${request.method()} ${url.pathname}`);
    await fulfillJson(route, { error: "unhandled_admin_ui_fixture" }, 500);
  });

  await page.goto("/admin");
  await expect(page.getByRole("heading", { name: "Documentos", exact: true })).toBeVisible();
  return harness;
}

// The mark of a notice that stays until it is dismissed. "keeps an error notice…" holds it to that.
async function expectStays(page: Page): Promise<void> {
  await expect(page.locator(".toast svg")).toHaveCount(1);
}

async function openView(page: Page, name: string): Promise<void> {
  await page.getByRole("button", { name, exact: true }).click();
  await expect(page.getByRole("heading", { name, exact: true, level: 1 })).toBeVisible();
}

// The routes a second owner needs to sign in after the first one signs out.
async function answerAccountSwitch(route: Route, url: URL): Promise<boolean> {
  if (url.pathname === "/api/auth/logout") {
    await fulfillJson(route, {});
    return true;
  }
  if (url.pathname === "/api/auth/bootstrap-status") {
    await fulfillJson(route, { bootstrapAvailable: false });
    return true;
  }
  if (url.pathname === "/api/auth/login") {
    await fulfillJson(route, {
      user: { ...OWNER, id: "next-ui-coverage-owner", email: "next-owner@example.org" },
      token: "next-ui-coverage-token"
    });
    return true;
  }
  return false;
}

async function switchAccount(page: Page): Promise<void> {
  await page.getByTitle("Cerrar sesión").click();
  await page.getByLabel("Correo").fill("next-owner@example.org");
  await page.getByLabel("Contraseña").fill("next-owner-password");
  await page.getByRole("button", { name: "Continuar" }).click();
  await expect(page.getByRole("heading", { name: "Documentos", exact: true })).toBeVisible();
}

// Gives a late answer the frames it would need to reach the screen.
async function settleFrames(page: Page): Promise<void> {
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
}

test("covers every owner navigation surface with accessible filters and no app runtime errors", async ({ page }) => {
  const runtimeErrors: string[] = [];
  page.on("pageerror", (error) => runtimeErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") runtimeErrors.push(message.text());
  });
  const harness = await installOwnerAdmin(page);

  await expect(page.getByTitle("Ambiente de emisión activo")).toContainText("Pruebas");
  await expect(page.locator(".topbar").getByText(OWNER.name)).toBeVisible();
  const mainNavigation = page.getByRole("navigation", { name: "Navegación principal" });
  await expect(mainNavigation.getByRole("group", { name: "Operación" }).getByRole("button", { name: "Documentos" })).toBeVisible();
  await expect(mainNavigation.getByRole("group", { name: "Análisis" }).getByRole("button", { name: "Analítica" })).toBeVisible();
  await expect(mainNavigation.getByRole("group", { name: "Administración" }).getByRole("button", { name: "Configuración" })).toBeVisible();

  await expect(page.getByRole("heading", { name: "CDE rápido" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Buscar código, donante o correo" })).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Estado del documento" })).toBeVisible();

  await openView(page, "Donaciones");
  await expect(page.getByRole("heading", { name: "Buscar donaciones" })).toBeVisible();
  await expect(page.getByText("No hay donaciones que coincidan con los filtros.")).toBeVisible();

  await openView(page, "Donantes");
  await expect(page.getByRole("heading", { name: "Buscar donantes" })).toBeVisible();
  await page.getByLabel("Total desde").fill("20");
  await page.getByLabel("Total hasta").fill("10");
  await page.getByRole("button", { name: "Actualizar" }).click();
  await expect(page.getByRole("alert")).toHaveText("El monto desde no puede ser mayor que el monto hasta.");

  await openView(page, "Fallos");
  await expect(page.getByText("Sin fallos pendientes. Todo en orden.")).toBeVisible();

  await openView(page, "Contingencia");
  await expect(page.getByRole("heading", { name: "El CDE no usa modo de contingencia" })).toBeVisible();
  await expect(page.getByLabel("Flujo de reintento automático")).toBeVisible();

  await openView(page, "Auditoría");
  await expect(page.getByRole("textbox", { name: "Filtrar auditoría" })).toBeVisible();
  await expect(page.getByText("0 registros cargados.")).toBeVisible();

  await openView(page, "Analítica");
  await expect(page.getByRole("region", { name: "Filtros" })).toBeVisible();
  await expect(page.getByRole("group", { name: "Filtrar por tipo de donación" })).toHaveCount(0);

  await openView(page, "Usuarios");
  await expect(page.getByRole("button", { name: "Crear usuario" })).toBeVisible();

  await openView(page, "Exportar");
  await expect(page.getByRole("heading", { name: "F960" })).toBeVisible();
  await expect(page.getByRole("searchbox", { name: "Buscar donante o correo", exact: true })).toBeVisible();

  await openView(page, "Configuración");
  const settingsNavigation = page.getByRole("navigation", { name: "Secciones de credenciales" });
  await expect(settingsNavigation.getByRole("button")).toHaveCount(8);
  await expect(page.getByRole("button", { name: "Producción 01" }).first()).toBeDisabled();

  expect(harness.unhandledApiRequests).toEqual([]);
  expect(runtimeErrors).toEqual([]);
});

function analyticsWithData() {
  const months = [
    { key: "2026-06", totalCents: 671000, count: 164 },
    { key: "2026-07", totalCents: 705000, count: 172 },
    { key: "2026-08", totalCents: 214000, count: 52 }
  ];
  return {
    range: { from: "2026-06-01", to: "2026-08-09" },
    environment: "00",
    hasData: true,
    donorDetail: true,
    giving: {
      monthly: months.map((month) => ({ ...month, averageCents: Math.round(month.totalCents / month.count) })),
      weekly: [
        { key: "2026-07-27", totalCents: 174000, count: 42 },
        { key: "2026-08-03", totalCents: 214000, count: 52 }
      ],
      giftSplit: months.map((month) => ({ key: month.key, diezmoCents: month.totalCents - 100000, ofrendaCents: 100000, otherCents: 0 })),
      donorMix: months.map((month) => ({ key: month.key, newDonors: 10, returningDonors: 60 })),
      yoy: [],
      topDonors: []
    },
    geography: { departments: [], municipalities: [], foreign: [] },
    funnel: { created: 200, datos: 160, paid: 150, completed: 148, datosDropPct: 20, paidDropPct: 6.3, completedDropPct: 1.3, medianMinutesToPay: 3 },
    mhHealth: { medianLatencySeconds: 2, p90LatencySeconds: 7, weeklyRejections: [], weeklyDeferred: [] },
    email: { weekly: [] },
    cohorts: [{ cohort: "2026-06", size: 40, retention: [100, 70, 55] }],
    lapsed: { count: 0, donors: [] },
    heatmap: [
      { day: 6, hour: 8, count: 4 },
      { day: 6, hour: 10, count: 12 },
      { day: 2, hour: 20, count: 3 }
    ],
    projection: { currentMonthKey: "2026-08", currentMonthCents: 214000, movingAverageCents: 672000, runRateCents: 737000 },
    summary: {
      channels: [
        { channel: "ONLINE", totalCents: 1590000, count: 388 },
        { channel: "STRIPE", totalCents: 0, count: 0 },
        { channel: "MANUAL", totalCents: 410000, count: 12 }
      ],
      totalCents: 2000000,
      count: 400,
      previous: { range: { from: "2026-03-01", to: "2026-05-09" }, totalCents: 1600000, count: 500 },
      lastYear: { range: { from: "2025-06-01", to: "2025-08-09" }, totalCents: 0, count: 0 }
    }
  };
}

test("shows one Analítica section at a time and reveals exact chart values on keyboard and hover", async ({ page }) => {
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname !== "/api/analytics") return false;
    await fulfillJson(route, { analytics: analyticsWithData() });
    return true;
  });
  await openView(page, "Analítica");

  const kpis = page.locator(".analytics-kpis > div");
  const total = kpis.filter({ hasText: "Total del período" });
  await expect(total).toContainText("$20,000.00");
  await expect(total).toContainText("▲ 25 % vs. el período anterior (01/03 – 09/05/2026)");
  await expect(total).toContainText("Sin donaciones en el mismo período del año anterior");
  await expect(kpis.nth(1)).toContainText("Donaciones400▼ 20 % vs. el período anterior");
  const channels = kpis.filter({ hasText: "Por canal" }).getByRole("listitem");
  await expect(channels).toHaveCount(2);
  await expect(channels.nth(0)).toContainText("En línea (Wompi)");
  await expect(channels.nth(0)).toContainText("80 % · 388 donaciones");
  await expect(channels.nth(1)).toContainText("CDE emitidos a mano");
  await expect(channels.nth(1)).toContainText("$4,100.00");

  const sections = page.getByRole("tablist", { name: "Secciones de analítica" });
  await expect(sections.getByRole("tab", { name: "Tendencias de donación" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("heading", { name: "Total mensual" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Embudo de conversión" })).toHaveCount(0);

  // The gift-type switch changes the monthly chart only, so it sits on that chart and
  // not among the page filters, and leaves with it.
  const giftType = page.getByRole("group", { name: "Filtrar por tipo de donación" });
  await expect(page.getByRole("region", { name: "Filtros" }).getByRole("group", { name: "Filtrar por tipo de donación" })).toHaveCount(0);
  const granularity = page.getByRole("group", { name: "Granularidad del recaudo" });
  await granularity.getByRole("button", { name: "Semanal" }).click();
  await expect(page.getByRole("heading", { name: "Recaudo semanal" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Total mensual" })).toHaveCount(0);
  await expect(giftType).toHaveCount(0);
  await granularity.getByRole("button", { name: "Mensual" }).click();

  const monthlyCard = page.locator(".analytics-card", { has: page.getByRole("heading", { name: "Total mensual" }) });
  await expect(monthlyCard.getByRole("group", { name: "Filtrar por tipo de donación" })).toBeVisible();
  await giftType.getByRole("button", { name: "Diezmo" }).click();
  await expect(monthlyCard).toContainText("Total mensual de los diezmos aceptados en el período.");
  await giftType.getByRole("button", { name: "Ofrenda" }).click();
  await expect(monthlyCard).toContainText("Total mensual de las ofrendas aceptadas en el período.");
  await giftType.getByRole("button", { name: "Todos" }).click();
  await expect(monthlyCard).toContainText("Total mensual de todas las donaciones aceptadas en el período.");
  const monthlyChart = monthlyCard.getByRole("img", { name: /^Total mensual/ });
  const tooltip = monthlyCard.getByRole("status");
  await expect(tooltip).toBeEmpty();
  // Park the pointer: focusing can scroll the chart under it, and a hovered category
  // would then be the starting point instead of "no selection".
  await page.mouse.move(0, 0);
  await monthlyChart.focus();
  await page.keyboard.press("ArrowRight");
  await expect(tooltip).toContainText("jun 2026");
  await expect(tooltip).toContainText("$6,710.00");
  await page.keyboard.press("End");
  await expect(tooltip).toContainText("ago 2026");
  await page.keyboard.press("Escape");
  await expect(tooltip).toBeEmpty();

  const chartBox = await monthlyChart.boundingBox();
  if (!chartBox) throw new Error("The monthly chart has no layout box.");
  await page.mouse.move(chartBox.x + chartBox.width - 20, chartBox.y + chartBox.height / 2);
  await expect(tooltip).toContainText("$2,140.00");

  await sections.getByRole("tab", { name: "Tendencias de donación" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(sections.getByRole("tab", { name: "Embudo y operación" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("heading", { name: "Embudo de conversión" })).toBeVisible();

  await sections.getByRole("tab", { name: "Análisis profundo" }).click();
  const heatmap = page.getByRole("table", { name: /^Mapa de calor/ });
  await expect(heatmap.getByRole("columnheader", { name: "8", exact: true })).toBeVisible();
  await expect(heatmap.getByRole("columnheader", { name: "20", exact: true })).toBeVisible();
  await expect(heatmap.getByRole("columnheader", { name: "7", exact: true })).toHaveCount(0);
  await expect(heatmap.getByRole("columnheader", { name: "21", exact: true })).toHaveCount(0);
});

test("tells the operator in Analítica what is pending and which environment is being viewed", async ({ page }) => {
  let pending = true;
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname === "/api/analytics") {
      await fulfillJson(route, { analytics: analyticsWithData() });
      return true;
    }
    if (!pending) return false;
    if (url.pathname === "/api/documents" && url.searchParams.get("attention") === "failures") {
      await fulfillJson(route, { documents: [{ id: "dte_failed_1" }, { id: "dte_failed_2" }], hasMore: false, nextCursor: null, limit: 50 });
      return true;
    }
    if (url.pathname === "/api/wompi-events/issuance-failures") {
      await fulfillJson(route, { failures: [{ id: "wompi_failed_1" }] });
      return true;
    }
    return false;
  });
  await openView(page, "Analítica");

  const pendingStrip = page.getByRole("region", { name: "Pendientes de operación" });
  await expect(pendingStrip).toContainText("Requiere atención: 2 CDE con fallo · 1 pago sin CDE");

  await expect(page.getByText("el ambiente de emisión activo es")).toHaveCount(0);
  await page.getByLabel("Ambiente").selectOption("01");
  await expect(page.getByText("Está viendo el ambiente Producción; el ambiente de emisión activo es Pruebas.")).toBeVisible();
  await page.getByLabel("Ambiente").selectOption("00");
  await expect(page.getByText("el ambiente de emisión activo es")).toHaveCount(0);

  pending = false;
  await pendingStrip.getByRole("button", { name: "Abrir Fallos" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Fallos" })).toBeVisible();

  await openView(page, "Analítica");
  await expect(pendingStrip).toContainText("Sin fallos pendientes. Todo en orden.");
  await expect(pendingStrip.getByRole("button")).toHaveCount(0);
});

test("opens Analítica on the test environment when the active one cannot be read", async ({ page }) => {
  const environments: Array<string | null> = [];
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname === "/api/settings/emission-environment") {
      await fulfillJson(route, { error: "unavailable" }, 503);
      return true;
    }
    if (url.pathname === "/api/analytics") environments.push(url.searchParams.get("environment"));
    return false;
  });
  await openView(page, "Analítica");
  await expect.poll(() => environments).toEqual(["00"]);
});

test("opens Analítica on the active environment", async ({ page }) => {
  const environments: Array<string | null> = [];
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname === "/api/settings/emission-environment") {
      await fulfillJson(route, {
        emissionEnvironment: { environment: "01", source: "deployment_default", appEnv: "production", locked: true, allowedEnvironments: ["01"] }
      });
      return true;
    }
    if (url.pathname === "/api/analytics") environments.push(url.searchParams.get("environment"));
    return false;
  });
  await openView(page, "Analítica");
  await expect(page.getByLabel("Ambiente")).toHaveValue("01");
  await expect.poll(() => environments).toEqual(["01"]);
});

test("drops an Analítica answer that arrives after the period changed", async ({ page }) => {
  let releaseFirst = () => {};
  const firstAnswer = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let firstAsked = false;
  let answered = 0;
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname !== "/api/analytics") return false;
    const first = url.searchParams.get("from") === "2026-06-01";
    if (first) {
      firstAsked = true;
      await firstAnswer;
    }
    const data = analyticsWithData();
    await fulfillJson(route, { analytics: { ...data, summary: { ...data.summary, count: first ? 111 : 222 } } });
    answered += 1;
    return true;
  });
  const gifts = page.locator(".analytics-kpis > div", { has: page.getByText("Donaciones", { exact: true }) });
  try {
    await openView(page, "Analítica");
    await expect.poll(() => firstAsked).toBe(true);
    await page.getByLabel("Período").selectOption("anio");
    await expect(gifts.locator("dd").first()).toHaveText("222");
    const late = page.waitForResponse((response) => response.url().includes("from=2026-06-01"));
    releaseFirst();
    await (await late).finished();
    await expect.poll(() => answered).toBe(2);
    await settleFrames(page);
    await expect(gifts.locator("dd").first()).toHaveText("222");
  } finally {
    releaseFirst();
  }
});

test("clears the Analítica figures and says why when a period cannot be read", async ({ page }) => {
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname !== "/api/analytics") return false;
    if (url.searchParams.get("from") === "2026-06-01") await fulfillJson(route, { analytics: analyticsWithData() });
    else await fulfillJson(route, { error: "Fallo de prueba" }, 500);
    return true;
  });
  await openView(page, "Analítica");
  await expect(page.locator(".analytics-kpis")).toBeVisible();
  await page.getByLabel("Período").selectOption("anio");
  await expect(page.locator(".toast")).toContainText("Fallo de prueba");
  await expect(page.locator(".analytics-kpis")).toHaveCount(0);
});

test("keeps the Analítica filters between sections and forgets them with the account", async ({ page }) => {
  let secondAccount = false;
  let releaseNext = () => {};
  const nextAnswers = new Promise<void>((resolve) => { releaseNext = resolve; });
  await installOwnerAdmin(page, async (route, url) => {
    if (await answerAccountSwitch(route, url)) return true;
    const attention = url.pathname === "/api/documents" && url.searchParams.get("attention") === "failures";
    if (secondAccount && (attention || url.pathname === "/api/analytics")) await nextAnswers;
    if (attention) {
      await fulfillJson(route, { documents: [{ id: "dte_failed_1" }], hasMore: false, nextCursor: null, limit: 50 });
      return true;
    }
    if (url.pathname === "/api/analytics") {
      await fulfillJson(route, { analytics: analyticsWithData() });
      return true;
    }
    return false;
  });
  const strip = page.getByRole("region", { name: "Pendientes de operación" });
  const giftType = page.getByRole("group", { name: "Filtrar por tipo de donación" });
  try {
    await openView(page, "Analítica");
    await page.getByLabel("Período").selectOption("personalizado");
    await page.getByLabel("Desde").fill("2026-07-15");
    await page.getByLabel("Ambiente").selectOption("01");
    await giftType.getByRole("button", { name: "Diezmo" }).click();
    await expect(strip).toContainText("1 CDE con fallo");

    await openView(page, "Auditoría");
    await openView(page, "Analítica");
    await expect(page.getByLabel("Período")).toHaveValue("personalizado");
    await expect(page.getByLabel("Desde")).toHaveValue("2026-07-15");
    await expect(page.getByLabel("Ambiente")).toHaveValue("01");
    await expect(giftType.getByRole("button", { name: "Diezmo" })).toHaveAttribute("aria-pressed", "true");

    secondAccount = true;
    await switchAccount(page);
    await openView(page, "Analítica");
    await expect(page.getByText("Cargando analítica…")).toBeVisible();
    await expect(strip).toHaveCount(0);
    await expect(page.getByLabel("Período")).toHaveValue("trimestre");
    await expect(page.getByLabel("Ambiente")).toHaveValue("00");
    releaseNext();
    await expect(strip).toContainText("1 CDE con fallo");
    await expect(giftType.getByRole("button", { name: "Todos" })).toHaveAttribute("aria-pressed", "true");
    await page.getByLabel("Período").selectOption("personalizado");
    await expect(page.getByLabel("Desde")).not.toHaveValue("2026-07-15");
  } finally {
    releaseNext();
  }
});

test("shows donor names in Analítica only when the API sends donor detail", async ({ page }) => {
  let donorDetail = false;
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname !== "/api/analytics") return false;
    const analytics = analyticsWithData();
    const donor = { donorName: "Donante Ejemplo", donorEmail: "donante@example.org", totalCents: 50000 };
    await fulfillJson(route, {
      analytics: {
        ...analytics,
        donorDetail,
        giving: { ...analytics.giving, topDonors: donorDetail ? [{ ...donor, count: 4 }] : [] },
        lapsed: { count: 1, donors: donorDetail ? [{ ...donor, lastGiftAt: "2026-06-02T18:00:00.000Z" }] : [] }
      }
    });
    return true;
  });
  await openView(page, "Analítica");
  const sections = page.getByRole("tablist", { name: "Secciones de analítica" });
  const topDonors = page.locator(".analytics-card", { has: page.getByRole("heading", { name: "Top 10 donantes recurrentes" }) });
  const lapsed = page.locator(".analytics-card", { has: page.getByRole("heading", { name: "Donantes inactivos" }) });

  await expect(topDonors).toContainText("Los nombres de donantes son visibles solo para administradores.");
  await expect(topDonors.getByRole("table")).toHaveCount(0);
  await sections.getByRole("tab", { name: "Análisis profundo" }).click();
  await expect(lapsed.locator("dd")).toHaveText("1");
  await expect(lapsed).toContainText("Los nombres de donantes son visibles solo para administradores.");
  await expect(lapsed.getByRole("table")).toHaveCount(0);

  donorDetail = true;
  await page.reload();
  await openView(page, "Analítica");
  await expect(topDonors.getByRole("table")).toContainText("Donante Ejemplo");
  await sections.getByRole("tab", { name: "Análisis profundo" }).click();
  await expect(lapsed.getByRole("table")).toContainText("donante@example.org");
});

test("edits Salvadoran and U.S. email templates separately while identifying the fixed U.S. PDFs", async ({ page }) => {
  const savedRequests: Array<{
    scope?: "SV_CDE" | "US_STRIPE";
    templates: Record<string, { subject: string; body: string }>;
  }> = [];
  let lastSavedResponse: Record<string, { subject: string; body: string }> | null = null;
  let lastGetResponse: Record<string, { subject: string; body: string }> | null = null;
  const definitions = [
    {
      type: "dteReceipt",
      scope: "SV_CDE",
      label: "Envío de comprobante",
      description: "Correo que recibe el donante con su CDE en PDF y JSON.",
      defaultSubject: "Comprobante de su donación {{numeroControl}}",
      defaultBody: "Cuerpo salvadoreño",
      placeholders: ["{{numeroControl}}", "{{donante}}", "{{monto}}"]
    },
    {
      type: "dteInvalidation",
      scope: "SV_CDE",
      label: "Invalidación de comprobante",
      description: "Correo que recibe el donante cuando su CDE queda invalidado.",
      defaultSubject: "Invalidación de su comprobante {{numeroControl}}",
      defaultBody: "Cuerpo de invalidación",
      placeholders: ["{{numeroControl}}", "{{donante}}", "{{estado}}"]
    },
    {
      type: "stripeAcknowledgment",
      scope: "US_STRIPE",
      label: "Constancia inmediata",
      description: "Se envía al confirmarse una donación única o mensual de Stripe.",
      defaultSubject: "Constancia de su donación",
      defaultBody: "Primera\r\nSegunda",
      placeholders: ["{{donante}}", "{{monto}}", "{{nombreLegal}}"]
    },
    {
      type: "stripeRefund",
      scope: "US_STRIPE",
      label: "Corrección o revocación por reembolso",
      description: "Reemplaza o revoca la constancia anterior según el monto reembolsado.",
      defaultSubject: "{{tipoConstancia}} de su donación",
      defaultBody: "Cuerpo de reembolso",
      placeholders: ["{{donante}}", "{{tipoConstancia}}", "{{montoNeto}}"]
    },
    {
      type: "stripeAnnualStatement",
      scope: "US_STRIPE",
      label: "Constancia anual",
      description: "Resume el total neto anual.",
      defaultSubject: "Constancia anual {{anio}} — EE. UU.",
      defaultBody: "Cuerpo anual",
      placeholders: ["{{donante}}", "{{anio}}", "{{totalNeto}}"]
    }
  ];
  // The stored legacy row has only the two Salvadoran definitions. The real GET
  // normalizes it before it reaches the browser, so the editor still receives all five.
  let persistedTemplates = Object.fromEntries(definitions
    .filter((definition) => definition.scope === "SV_CDE")
    .map((definition) => [definition.type, { subject: definition.defaultSubject, body: definition.defaultBody }]));
  const cloneTemplates = (templates: Record<string, { subject: string; body: string }>) => Object.fromEntries(
    Object.entries(templates).map(([type, template]) => [type, { ...template }])
  );
  const normalizedTemplates = () => Object.fromEntries(definitions.map((definition) => [
    definition.type,
    { ...(persistedTemplates[definition.type] ?? { subject: definition.defaultSubject, body: definition.defaultBody }) }
  ]));
  const expectIndependentTemplateLeaves = (
    requestIndex: number,
    types: string[],
    response: Record<string, { subject: string; body: string }> | null
  ) => {
    for (const type of types) {
      const submitted = savedRequests[requestIndex]?.templates[type];
      const stored = persistedTemplates[type];
      const returned = response?.[type];
      expect(submitted).toBeDefined();
      expect(stored).toBeDefined();
      expect(returned).toBeDefined();
      expect(submitted).not.toBe(stored);
      expect(submitted).not.toBe(returned);
      expect(stored).not.toBe(returned);
    }
  };
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname !== "/api/settings/email-templates") return false;
    const method = route.request().method();
    if (method === "PUT") {
      const payload = route.request().postDataJSON() as {
        scope?: "SV_CDE" | "US_STRIPE";
        templates: Record<string, { subject: string; body: string }>;
      };
      savedRequests.push({ scope: payload.scope, templates: cloneTemplates(payload.templates) });
      if (payload.scope === "SV_CDE" && savedRequests.length === 1) {
        persistedTemplates = normalizedTemplates();
      }
      persistedTemplates = payload.scope
        ? { ...cloneTemplates(persistedTemplates), ...cloneTemplates(payload.templates) }
        : cloneTemplates(payload.templates);
    }
    const templates = normalizedTemplates();
    if (method === "PUT") lastSavedResponse = cloneTemplates(templates);
    else lastGetResponse = cloneTemplates(templates);
    await fulfillJson(route, {
      emailTemplates: {
        definitions,
        placeholders: ["{{numeroControl}}", "{{donante}}", "{{monto}}"],
        templates
      }
    });
    return true;
  });

  await openView(page, "Configuración");
  await page.getByRole("button", { name: /^Plantillas/ }).click();

  const templatePanel = page.locator(".email-template-panel");
  const salvadoranTemplates = templatePanel.getByRole("region", { name: "Plantillas de El Salvador — CDE" });
  const usTemplates = templatePanel.getByRole("region", { name: "Plantillas de EE. UU. — Stripe 501(c)(3)" });
  await expect(salvadoranTemplates.getByRole("heading", { name: "El Salvador — CDE" })).toBeVisible();
  await expect(salvadoranTemplates.getByRole("button", { name: "Guardar plantillas de El Salvador" })).toBeVisible();
  await expect(usTemplates.getByRole("heading", { name: "EE. UU. — Stripe 501(c)(3)" })).toBeVisible();
  await expect(usTemplates.getByText("PDF legal protegido")).toBeVisible();
  await expect(usTemplates.getByText(/El asunto y cuerpo de estos correos son editables/)).toBeVisible();
  await expect(usTemplates.getByRole("textbox")).toHaveCount(6);

  for (const definition of definitions) {
    const editor = templatePanel.getByRole("region", { name: definition.label, exact: true });
    await expect(editor).toBeVisible();
    await expect(editor.getByRole("textbox", { name: `Asunto — ${definition.label}`, exact: true })).toBeVisible();
    await expect(editor.getByRole("textbox", { name: `Cuerpo del correo — ${definition.label}`, exact: true })).toBeVisible();
    await expect(editor.getByRole("toolbar", { name: `Formato del cuerpo — ${definition.label}`, exact: true })).toBeVisible();
    for (const format of ["Negrita", "Cursiva", "Subrayado", "Cita"]) {
      await expect(editor.getByRole("button", { name: `${format} — ${definition.label}`, exact: true })).toBeVisible();
    }
  }

  const savedSalvadoranSubject = "Comprobante legado actualizado {{numeroControl}}";
  const receipt = salvadoranTemplates.getByRole("region", { name: "Envío de comprobante", exact: true });
  const receiptSubject = receipt.getByRole("textbox", { name: "Asunto — Envío de comprobante", exact: true });
  await receiptSubject.fill(savedSalvadoranSubject);
  await salvadoranTemplates.getByRole("button", { name: "Guardar plantillas de El Salvador" }).click();
  await expect.poll(() => savedRequests).toHaveLength(1);
  expect(savedRequests[0]?.scope).toBe("SV_CDE");
  expect(Object.keys(savedRequests[0]?.templates ?? {}).sort()).toEqual(["dteInvalidation", "dteReceipt"]);
  await expect(page.getByRole("status")).toHaveText("Plantillas de El Salvador actualizadas");
  await expect(page.getByRole("status")).not.toContainText("Vuelva a cargar las plantillas antes de guardar.");
  expect(Object.keys(persistedTemplates)).toEqual(definitions.map((definition) => definition.type));
  expect(persistedTemplates.dteReceipt?.subject).toBe(savedSalvadoranSubject);
  expect(Object.keys(lastSavedResponse ?? {})).toEqual(definitions.map((definition) => definition.type));
  expect(lastSavedResponse?.dteReceipt.subject).toBe(savedSalvadoranSubject);
  expectIndependentTemplateLeaves(0, ["dteReceipt", "dteInvalidation"], lastSavedResponse);
  await expect(receiptSubject).toHaveValue(savedSalvadoranSubject);

  await page.reload();
  await expect(page.getByRole("heading", { name: "Documentos", exact: true })).toBeVisible();
  await openView(page, "Configuración");
  await page.getByRole("button", { name: /^Plantillas/ }).click();
  expect(Object.keys(lastGetResponse ?? {})).toEqual(definitions.map((definition) => definition.type));
  expect(lastGetResponse?.dteReceipt.subject).toBe(savedSalvadoranSubject);
  await expect(receiptSubject).toHaveValue(savedSalvadoranSubject);

  const immediate = templatePanel.getByRole("region", { name: "Constancia inmediata", exact: true });
  const body = immediate.getByRole("textbox", { name: "Cuerpo del correo — Constancia inmediata", exact: true });
  await expect(body).toHaveValue("Primera\nSegunda");
  await body.evaluate((textarea: HTMLTextAreaElement) => textarea.select());
  await immediate.getByRole("button", { name: "Negrita — Constancia inmediata", exact: true }).click();
  await expect(body).toHaveValue("**Primera**\n**Segunda**");
  await expect(body).toBeFocused();
  await expect.poll(() => body.evaluate((textarea: HTMLTextAreaElement) => [textarea.selectionStart, textarea.selectionEnd]))
    .toEqual([2, 21]);

  const applyMultilineFormat = async (button: string, expected: string, expectedSelection: [number, number]) => {
    await body.fill("Primera\nSegunda\n\nTercera");
    await body.evaluate((textarea: HTMLTextAreaElement) => textarea.select());
    await immediate.getByRole("button", { name: `${button} — Constancia inmediata`, exact: true }).click();
    await expect(body).toHaveValue(expected);
    await expect.poll(() => body.evaluate((textarea: HTMLTextAreaElement) => [textarea.selectionStart, textarea.selectionEnd]))
      .toEqual(expectedSelection);
  };
  await applyMultilineFormat("Negrita", "**Primera**\n**Segunda**\n\n**Tercera**", [2, 34]);
  await applyMultilineFormat("Cursiva", "*Primera*\n*Segunda*\n\n*Tercera*", [1, 29]);
  await applyMultilineFormat("Subrayado", "++Primera++\n++Segunda++\n\n++Tercera++", [2, 34]);
  await body.fill("Texto");
  await body.evaluate((textarea: HTMLTextAreaElement) => textarea.select());
  await immediate.getByRole("button", { name: "Cita — Constancia inmediata", exact: true }).click();
  await expect(body).toHaveValue("> Texto");
  await immediate.getByRole("textbox", { name: "Asunto — Constancia inmediata", exact: true }).fill("Gracias por su entrega, {{donante}}");
  await usTemplates.getByRole("button", { name: "Guardar plantillas de EE. UU." }).click();
  await expect.poll(() => savedRequests).toHaveLength(2);
  expect(savedRequests[1]?.scope).toBe("US_STRIPE");
  expect(Object.keys(savedRequests[1]?.templates ?? {}).sort())
    .toEqual(["stripeAcknowledgment", "stripeAnnualStatement", "stripeRefund"]);
  await expect.poll(() => lastSavedResponse?.stripeAcknowledgment.subject ?? null)
    .toBe("Gracias por su entrega, {{donante}}");
  expect(lastSavedResponse?.stripeAcknowledgment.body).toBe("> Texto");
  expect(lastSavedResponse?.dteReceipt.subject).toBe(savedSalvadoranSubject);
  expectIndependentTemplateLeaves(1, ["stripeAcknowledgment", "stripeAnnualStatement", "stripeRefund"], lastSavedResponse);
  await expect(receiptSubject).toHaveValue(savedSalvadoranSubject);
});

test("paginates every long preview table in Exportar without changing its data source", async ({ page }) => {
  const rows = Array.from({ length: 23 }, (_, index) => {
    const number = index + 1;
    return {
      fechaEmision: `2026-08-${String(number).padStart(2, "0")}`,
      nombre: `F960 Donante ${number}`,
      correo: `f960-${number}@example.org`,
      nit: "",
      dui: String(100000000 + number),
      monto: `${number}.00`,
      periodo: "082026",
      codigoGeneracion: `generation-${number}`,
      sello: `seal-${number}`,
      numeroControl: `DTE-${number}`
    };
  });
  const svDonors = Array.from({ length: 23 }, (_, index) => {
    const number = index + 1;
    return {
      groupKey: `sv-${number}`,
      donorName: `Donante SV ${number}`,
      donorEmail: `sv-${number}@example.org`,
      previousEmails: [],
      hasEmail: true,
      count: 1,
      totalLabel: `$${number}.00`,
      hasTestEnvironment: true,
      dossierTooLarge: false
    };
  });
  const usDonors = Array.from({ length: 23 }, (_, index) => {
    const number = index + 1;
    return {
      donorKey: `us-${number}`,
      donorName: `Donante EE. UU. ${number}`,
      donorEmail: `us-${number}@example.org`,
      hasEmail: true,
      count: 1,
      grossTotalLabel: `$${number}.00`,
      refundedTotalLabel: "$0.00",
      netTotalLabel: `$${number}.00`
    };
  });
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname === "/api/exports/f960") {
      await fulfillJson(route, { rows, rowCount: rows.length, amountTotal: "276.00" });
      return true;
    }
    if (url.pathname === "/api/certificates/annual") {
      await fulfillJson(route, { year: 2026, donors: svDonors, hasMore: false, nextCursor: null });
      return true;
    }
    if (url.pathname === "/api/statements/stripe/annual" && route.request().method() === "GET") {
      await fulfillJson(route, {
        year: 2026,
        livemode: false,
        timeZone: "America/New_York",
        donors: usDonors,
        hasMore: false,
        nextCursor: null
      });
      return true;
    }
    return false;
  });

  await openView(page, "Exportar");

  const f960 = page.locator("section.export-panel").filter({ has: page.getByRole("heading", { name: "F960", exact: true }) });
  const sv = page.locator("section.export-panel").filter({ has: page.getByRole("heading", { name: "El Salvador — CDE", exact: true }) });
  const us = page.locator("section.export-panel").filter({ has: page.getByRole("heading", { name: "EE. UU. — Stripe", exact: true }) });

  for (const [panel, label] of [
    [f960, "F960"],
    [sv, "constancias de El Salvador"],
    [us, "constancias de EE. UU."]
  ] as const) {
    await expect(panel.locator("tbody tr")).toHaveCount(10);
    await expect(panel.getByRole("navigation", { name: `Paginación de ${label}` })).toContainText("Página 1 de 3");
  }

  const f960Pagination = f960.getByRole("navigation", { name: "Paginación de F960" });
  await f960Pagination.getByRole("button", { name: "Siguiente" }).click();
  await expect(f960.locator("tbody tr").first()).toContainText("F960 Donante 11");
  await expect(f960Pagination).toContainText("Página 2 de 3");
});

test("lists both lanes in Donaciones, filters server-side, and loads older gifts by cursor", async ({ page }) => {
  const requests: Array<{ query: URLSearchParams; search: URLSearchParams }> = [];
  const ledgerRow = (overrides: Record<string, unknown>) => ({
    lane: "SV",
    receivedAt: "2026-09-28T16:00:44.000Z",
    amountCents: 2_500,
    refundedAmountCents: 0,
    frequency: "ONCE",
    giftType: "DIEZMO",
    donorName: null,
    donorEmail: null,
    documentId: null,
    numeroControl: null,
    documentStatus: null,
    giftStatus: null,
    acknowledgmentStatus: null,
    ...overrides
  });
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname !== "/api/donations") return false;
    requests.push({ query: url.searchParams, search: new URLSearchParams(route.request().headers()["x-search"] ?? "") });
    if (url.searchParams.get("cursor") === "page-2") {
      await fulfillJson(route, {
        donations: [ledgerRow({ id: "di_older", donorName: "Donante Antiguo", receivedAt: "2026-01-05T16:00:00.000Z" })],
        hasMore: false,
        nextCursor: null,
        limit: 50
      });
      return true;
    }
    await fulfillJson(route, {
      donations: [
        ledgerRow({
          id: "stripe_gift_ana",
          lane: "US",
          amountCents: 22_500,
          donorName: "Ana C Delgado",
          donorEmail: "ana@example.org",
          giftStatus: "PAID",
          acknowledgmentStatus: "SENT"
        }),
        ledgerRow({
          id: "di_beto",
          donorName: "Beto Ruiz",
          documentId: "doc_beto",
          numeroControl: "DTE-15-M001P004-000000000000042",
          documentStatus: "ACCEPTED"
        })
      ],
      hasMore: true,
      nextCursor: "page-2",
      limit: 50
    });
    return true;
  });

  await openView(page, "Donaciones");
  const table = page.getByRole("table", { name: "Donaciones" });
  const ana = table.getByRole("row").filter({ hasText: "Ana C Delgado" });
  await expect(ana).toContainText("EE. UU.");
  await expect(ana).toContainText("$225.00");
  await expect(ana).toContainText("Agradecimiento enviado");
  const beto = table.getByRole("row").filter({ hasText: "Beto Ruiz" });
  await expect(beto).toContainText("El Salvador");
  await expect(beto).toContainText("DTE-15-M001P004-000000000000042");

  await page.getByRole("button", { name: "Cargar más" }).click();
  await expect(table.getByRole("row").filter({ hasText: "Donante Antiguo" })).toBeVisible();
  await expect(table.getByRole("row").filter({ hasText: "Ana C Delgado" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Cargar más" })).toHaveCount(0);

  await page.getByLabel("Buscar").fill("delgado");
  await page.getByLabel("País").selectOption("US");
  await page.getByLabel("Desde").fill("2026-09-01");
  await page.getByRole("button", { name: "Actualizar" }).click();
  // The typed search rides the X-Search header, never the URL.
  await expect.poll(() => requests.at(-1)?.search.get("q")).toBe("delgado");
  const last = requests.at(-1)!;
  expect(last.query.has("q")).toBe(false);
  expect(last.query.get("lane")).toBe("US");
  expect(last.query.get("from")).toBe("2026-09-01");
  expect(last.query.get("cursor")).toBeNull();
});

function listedDocument(index: number, overrides: Record<string, unknown> = {}) {
  const n = String(index).padStart(2, "0");
  const at = `2026-08-0${index}T15:00:00.000Z`;
  return {
    id: `dte_${n}`,
    wompi_event_id: `wompi_${n}`,
    tipo_dte: "15",
    environment: "00",
    codigo_generacion: `A1B2C3D4-00${n}-4E5F-8A9B-0C1D2E3F40${n}`,
    numero_control: `DTE-15-M001P004-0000000000000${n}`,
    status: "ACCEPTED",
    plain_json: JSON.stringify({ identificacion: { tipoDte: "15", ambiente: "00" } }),
    signed_jws: "jws",
    sello_recibido: `2026ABCDEF0123456789ABCDEF01234567890${n}`,
    mh_estado: "PROCESADO",
    mh_observaciones_json: "[]",
    donor_email: `donante-${n}@example.org`,
    donor_name: `Donante Ejemplo ${n}`,
    amount_cents: 2500 * index,
    issued_at: at,
    accepted_at: at,
    contingency_period_id: null,
    transmission_deferred_at: null,
    post_accept_finalized_at: at,
    receipt_email_status: "SENT",
    receipt_email_requires_review: 0,
    created_at: at,
    updated_at: at,
    ...overrides
  };
}

const LONG_DONOR_EMAIL = "maria.fernanda.hernandez.rodriguez@example.org";

async function installDocumentList(page: Page): Promise<void> {
  const documents = [
    listedDocument(1),
    listedDocument(2, { donor_name: "María Ficticia Inventada de Rodríguez", donor_email: LONG_DONOR_EMAIL }),
    listedDocument(3, { status: "REJECTED", sello_recibido: null, mh_estado: "RECHAZADO", accepted_at: null })
  ];
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname === "/api/documents") {
      await fulfillJson(route, { documents, hasMore: false, nextCursor: null, limit: 50 });
      return true;
    }
    if (/^\/api\/documents\/dte_\d+$/.test(url.pathname)) {
      await fulfillJson(route, { donorDataVerified: false, receiptEmailDelivery: null, fiscalReconciliation: null, audit: [] });
      return true;
    }
    return false;
  });
}

test("keeps the Documentos list compact and opens a CDE from the keyboard", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await installDocumentList(page);

  const table = page.getByRole("table");
  const rows = table.locator("tbody tr");
  await expect(rows).toHaveCount(3);

  // A long name or email is cut to one line, not wrapped into a tall row, and the
  // full value stays reachable.
  const heights = await rows.evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().height));
  for (const height of heights) expect(height).toBeLessThanOrEqual(64);
  await expect(rows.nth(1).getByTitle(LONG_DONOR_EMAIL)).toBeVisible();

  // The shortened Sello gives its room to the donor until the list is wide enough.
  await expect(table.getByRole("columnheader", { name: "Sello" })).toBeHidden();
  await page.setViewportSize({ width: 1920, height: 900 });
  await expect(table.getByRole("columnheader", { name: "Sello" })).toBeVisible();

  await rows.nth(1).focus();
  await page.keyboard.press("Enter");
  await expect(rows.nth(1)).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".detail-panel")).toContainText("DTE-15-M001P004-000000000000002");
  expect(await rows.nth(1).evaluate((element) => getComputedStyle(element).boxShadow)).not.toBe("none");

  // The detail values share one size with the pinned email row.
  const donorValue = page.locator(".detail-panel dd", { hasText: "María Ficticia Inventada de Rodríguez" });
  expect(await donorValue.evaluate((element) => getComputedStyle(element).fontSize)).toBe("14px");
});

for (const section of ["Documentos", "Fallos"]) {
  test(`says why Actualizar failed in ${section}, and returns to sign-in when the session expired`, async ({ page }) => {
    const runtimeErrors: string[] = [];
    page.on("pageerror", (error) => runtimeErrors.push(error.message));
    let failure = 0;
    await installOwnerAdmin(page, async (route, url) => {
      if (url.pathname !== "/api/documents" || !failure) return false;
      await fulfillJson(route, { error: "Documentos no disponible" }, failure);
      return true;
    });
    await openView(page, section);
    await settleFrames(page);
    const refresh = page.getByTitle("Actualizar", { exact: true });

    failure = 503;
    await refresh.click();
    await expect(page.locator(".toast")).toContainText("Documentos no disponible");

    // The notice stays until it is dismissed. A list that did load takes it down.
    failure = 0;
    await refresh.click();
    await expect(page.locator(".toast")).toHaveCount(0, { timeout: 2000 });

    failure = 503;
    await refresh.click();
    await expect(page.locator(".toast")).toContainText("Documentos no disponible");
    failure = 0;
    await openView(page, "Auditoría");
    await expect(page.locator(".toast")).toHaveCount(0, { timeout: 2000 });
    failure = 503;
    await openView(page, section);
    await expect(page.locator(".toast")).toContainText("Documentos no disponible");

    failure = 401;
    await refresh.click();
    await expect(page.getByText("Su sesión expiró. Inicie sesión de nuevo.")).toBeVisible();
    expect(runtimeErrors).toEqual([]);
  });
}

test("keeps another action's failure notice when a list that once failed with the same words loads", async ({ page }) => {
  let failure = 0;
  await installOwnerAdmin(page, async (route, url) => {
    const list = url.pathname === "/api/documents";
    if (!list && !url.pathname.endsWith("/pdf")) return false;
    if (failure) await fulfillJson(route, { error: "Servicio no disponible" }, failure);
    else await fulfillJson(route, { documents: [listedDocument(1)], hasMore: false, nextCursor: null, limit: 50 });
    return true;
  });
  await openView(page, "Documentos");
  await page.getByRole("table").locator("tbody tr").first().click();
  await settleFrames(page);
  const refresh = page.getByTitle("Actualizar", { exact: true });
  const notice = page.locator(".toast");

  failure = 503;
  await refresh.click();
  await expect(notice).toContainText("Servicio no disponible");
  await notice.click();
  await expect(notice).toHaveCount(0);

  await page.getByRole("button", { name: "PDF", exact: true }).click();
  await expect(notice).toContainText("Servicio no disponible");
  failure = 0;
  const loaded = page.waitForResponse((response) => response.url().includes("/api/documents?"));
  await refresh.click();
  expect((await loaded).status()).toBe(200);
  await settleFrames(page);
  await expect(notice).toBeVisible();
});

for (const { name, act } of [
  { name: "a newer list has loaded", act: (page: Page) => page.getByTitle("Actualizar", { exact: true }).click() },
  { name: "the operator opened another section", act: (page: Page) => openView(page, "Auditoría") }
]) {
  for (const button of ["Actualizar", "Cargar más"]) {
    test(`drops a late failure of ${button} in Documentos once ${name}`, async ({ page }) => {
      let hold = false;
      let held = 0;
      let release = () => {};
      const late = new Promise<void>((resolve) => { release = resolve; });
      await installOwnerAdmin(page, async (route, url) => {
        if (url.pathname !== "/api/documents") return false;
        if (hold) {
          hold = false;
          held += 1;
          await late;
          await fulfillJson(route, { error: "Documentos no disponible" }, 503);
        } else {
          await fulfillJson(route, { documents: [listedDocument(1)], hasMore: true, nextCursor: "older", limit: 50 });
        }
        return true;
      });
      try {
        await openView(page, "Documentos");
        await expect(page.getByText("Mostrando 1 CDE")).toBeVisible();
        await settleFrames(page);
        hold = true;
        await page.getByRole("button", { name: button, exact: true }).click();
        await expect.poll(() => held).toBe(1);

        const newer = page.waitForResponse((response) => response.url().includes("/api/documents?"));
        await act(page);
        expect((await newer).status()).toBe(200);
        const failed = page.waitForResponse((response) => response.url().includes("/api/documents?"));
        release();
        expect((await failed).status()).toBe(503);
        await (await failed).finished();
        // Long enough for a notice to appear.
        await page.waitForTimeout(300);
        await expect(page.locator(".toast")).toHaveCount(0, { timeout: 1000 });
      } finally {
        release();
      }
    });
  }
}

const actualizar = (page: Page) => page.getByTitle("Actualizar", { exact: true }).click();
for (const { name, from, act, before } of [
  { name: "the operator opened Fallos", from: "Documentos", act: (page: Page) => openView(page, "Fallos") },
  { name: "the operator opened Documentos", from: "Fallos", act: (page: Page) => openView(page, "Documentos") },
  { name: "the operator chose another state", from: "Documentos", act: (page: Page) => page.getByLabel("Estado del documento").selectOption("REJECTED") },
  { name: "the operator searched", from: "Documentos", act: (page: Page) => page.getByLabel("Buscar código, donante o correo").fill("ficticia") },
  { name: "the list was loaded again", from: "Documentos", act: actualizar },
  { name: "an action loaded the list again", from: "Documentos", act: (page: Page) => page.getByRole("button", { name: "Reenviar correo" }).click() },
  { name: "a load asked for before it has answered", from: "Documentos", act: async () => {}, before: actualizar }
] as Array<{ name: string; from: string; act: (page: Page) => Promise<unknown>; before?: (page: Page) => Promise<unknown> }>) {
  test(`keeps a late page of ${from} out of the list on screen once ${name}`, async ({ page }) => {
    const held = { page: [] as Array<() => void>, list: [] as Array<() => void> };
    let holdList = false;
    let lists = 0;
    const cursors: Array<string | null> = [];
    await installOwnerAdmin(page, async (route, url) => {
      if (url.pathname.endsWith("/resend")) {
        await fulfillJson(route, { ok: true });
        return true;
      }
      if (url.pathname !== "/api/documents") return false;
      const cursor = url.searchParams.get("cursor");
      if (cursor) {
        cursors.push(cursor);
        if (cursors.length === 1) await new Promise<void>((resolve) => held.page.push(resolve));
        await fulfillJson(route, { documents: [listedDocument(cursors.length === 1 ? 8 : 9)], hasMore: false, nextCursor: null, limit: 50 });
        return true;
      }
      lists += 1;
      const list = lists;
      if (holdList) await new Promise<void>((resolve) => held.list.push(resolve));
      await fulfillJson(route, { documents: [listedDocument(1)], hasMore: true, nextCursor: `after-list-${list}`, limit: 50 });
      return true;
    });
    const rows = page.getByRole("table").locator("tbody tr");
    const more = page.getByRole("button", { name: "Cargar más", exact: true });
    try {
      await openView(page, from);
      await expect(more).toBeEnabled();
      await settleFrames(page);
      if (before) {
        holdList = true;
        await before(page);
        await expect.poll(() => held.list.length).toBe(1);
      }
      const listsBefore = lists;
      await more.click();
      await expect.poll(() => held.page.length).toBe(1);

      const loaded = page.waitForResponse((response) => response.url().includes("/api/documents?"));
      await act(page);
      held.list.forEach((release) => release());
      await (await loaded).finished();
      if (!before) expect(lists).toBe(listsBefore + 1);
      await settleFrames(page);

      const late = page.waitForResponse((response) => response.url().includes("cursor="));
      held.page[0]();
      await (await late).finished();
      await page.waitForTimeout(200);
      await expect(rows).toHaveCount(1);

      // The list on screen goes on from its own first page.
      await more.click();
      await expect(rows).toHaveCount(2);
      await expect(rows.nth(1)).toContainText("A1B2C3D4");
      expect(cursors).toEqual([expect.any(String), `after-list-${lists}`]);
      await expect(more).toHaveCount(0);
    } finally {
      held.list.forEach((release) => release());
      held.page.forEach((release) => release());
    }
  });
}

test("offers the next page of a new list while a page of the previous one is still on its way", async ({ page }) => {
  const held: Record<string, () => void> = {};
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname !== "/api/documents") return false;
    const cursor = url.searchParams.get("cursor");
    if (cursor) await new Promise<void>((resolve) => { held[cursor] = resolve; });
    const failures = url.searchParams.has("attention");
    await fulfillJson(route, cursor
      ? { documents: [listedDocument(failures ? 3 : 2)], hasMore: false, nextCursor: null, limit: 50 }
      : { documents: [listedDocument(1)], hasMore: true, nextCursor: failures ? "failures" : "documents", limit: 50 });
    return true;
  });
  const more = page.getByRole("button", { name: "Cargar más", exact: true });
  const loading = page.getByRole("button", { name: "Cargando", exact: true });
  try {
    await more.click();
    await expect(loading).toBeDisabled();
    await openView(page, "Fallos");
    await more.click();
    await expect.poll(() => Object.keys(held)).toEqual(["documents", "failures"]);

    // The old page's answer does not free the button of the page still on its way.
    const late = page.waitForResponse((response) => response.url().includes("cursor=documents"));
    held.documents();
    await (await late).finished();
    await page.waitForTimeout(200);
    await expect(loading).toBeDisabled();
    held.failures();
    await expect(page.getByRole("table").locator("tbody tr")).toHaveCount(2);
  } finally {
    Object.values(held).forEach((release) => release());
  }
});

test("does not add a late page while the list the operator asked for is still loading", async ({ page }) => {
  const held: Record<string, () => void> = {};
  const wait = (name: string) => new Promise<void>((resolve) => { held[name] = resolve; });
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname !== "/api/documents") return false;
    const cursor = url.searchParams.get("cursor");
    if (cursor) await wait("page");
    else if (url.searchParams.has("attention")) await wait("list");
    await fulfillJson(route, { documents: [listedDocument(cursor ? 2 : 1)], hasMore: !cursor, nextCursor: cursor ? null : "older", limit: 50 });
    return true;
  });
  try {
    await page.getByRole("button", { name: "Cargar más", exact: true }).click();
    await expect.poll(() => Object.keys(held)).toEqual(["page"]);
    await openView(page, "Fallos");
    await expect.poll(() => Object.keys(held)).toEqual(["page", "list"]);
    const late = page.waitForResponse((response) => response.url().includes("cursor="));
    held.page();
    await (await late).finished();
    await page.waitForTimeout(200);
    await expect(page.getByRole("table").locator("tbody tr")).toHaveCount(1);
  } finally {
    Object.values(held).forEach((release) => release());
  }
});

test("keeps the newer list when an older load of it answers last", async ({ page }) => {
  let hold = false;
  let release = () => {};
  const late = new Promise<void>((resolve) => { release = resolve; });
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname !== "/api/documents") return false;
    const failures = url.searchParams.has("attention");
    if (hold && !failures) await late;
    await fulfillJson(route, { documents: failures ? [] : [listedDocument(1)], hasMore: false, nextCursor: null, limit: 50 });
    return true;
  });
  try {
    await expect(page.getByText("Mostrando 1 CDE")).toBeVisible();
    await settleFrames(page);
    hold = true;
    await actualizar(page);
    await openView(page, "Fallos");
    await expect(page.getByText("Sin fallos pendientes. Todo en orden.")).toBeVisible();
    const answered = page.waitForResponse((response) => response.url().includes("/api/documents?"));
    release();
    await (await answered).finished();
    await page.waitForTimeout(200);
    await expect(page.getByText("Sin fallos pendientes. Todo en orden.")).toBeVisible();
  } finally {
    release();
  }
});

for (const [status, message, stays] of [
  ["QUEUED", "Corrección en cola", false],
  ["REJECTED", "Hacienda rechazó la corrección. Revise el detalle.", true],
  ["FAILED", "La corrección falló. Revise el detalle.", true],
  ["REVIEW_REQUIRED", "La corrección requiere revisión antes de continuar.", true]
] as const) {
  test(`${stays ? "keeps" : "lets go of"} the notice of a correction that is ${status}`, async ({ page }) => {
    let correctable = true;
    await installOwnerAdmin(page, async (route, url) => {
      if (url.pathname === "/api/documents") {
        await fulfillJson(route, { documents: [listedDocument(1, { status: "REJECTED" })], hasMore: false, nextCursor: null, limit: 50 });
      } else if (url.pathname.endsWith("/correction-data")) {
        await fulfillJson(route, {
          receptor: {
            tipoDocumento: "13", numDocumento: "10000002-7", nrc: null, nombre: "Ana Ficticia", codActividad: null, descActividad: null,
            correo: "ana@example.org", telefono: "70001111", codDomiciliado: 1, codPais: "SV",
            departamento: "06", municipio: "22", distrito: "01", complemento: "Colonia Centro"
          },
          targetStatus: "REJECTED", failureReason: "Dato no válido", correctable, guidance: null, activeCorrection: null
        });
      } else if (/\/(correct-and-retry|reissue)$/.test(url.pathname)) {
        await fulfillJson(route, { status });
      } else return false;
      return true;
    });
    const notice = page.locator(".toast");
    for (const submit of ["Guardar y reintentar", "Reemitir sin cambios"]) {
      correctable = submit === "Guardar y reintentar";
      await page.getByRole("button", { name: "Corregir y reintentar" }).click();
      if (correctable) await page.getByRole("dialog").getByLabel("Nombre o razón social").fill("Ana Ficticia Ejemplo");
      await page.getByRole("button", { name: submit }).click();
      await expect(notice).toHaveText(message);
      await expect(notice.locator("svg")).toHaveCount(stays ? 1 : 0);
      await notice.click();
    }
  });
}

test("loads the list on screen again when an action ends after the operator opened another", async ({ page }) => {
  let release = () => {};
  const late = new Promise<void>((resolve) => { release = resolve; });
  const lists: string[] = [];
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname.endsWith("/resend")) {
      await late;
      await fulfillJson(route, { ok: true });
      return true;
    }
    if (url.pathname !== "/api/documents") return false;
    const failures = url.searchParams.has("attention");
    lists.push(failures ? "Fallos" : "Documentos");
    await fulfillJson(route, { documents: failures ? [] : [listedDocument(1)], hasMore: false, nextCursor: null, limit: 50 });
    return true;
  });
  try {
    await page.getByRole("button", { name: "Reenviar correo" }).click();
    await openView(page, "Fallos");
    await expect(page.getByText("Sin fallos pendientes. Todo en orden.")).toBeVisible();
    lists.length = 0;
    release();
    await expect(page.locator(".toast")).toHaveText("Correo reenviado");
    await expect.poll(() => lists).toEqual(["Fallos"]);
    await page.waitForTimeout(200);
    await expect(page.getByText("Sin fallos pendientes. Todo en orden.")).toBeVisible();
  } finally {
    release();
  }
});

test("keeps an error notice until the operator dismisses it, and a success for six seconds", async ({ page }) => {
  let failing = true;
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname === "/api/documents") {
      await fulfillJson(route, { documents: [listedDocument(1)], hasMore: false, nextCursor: null, limit: 50 });
      return true;
    }
    if (url.pathname.endsWith("/pdf") || url.pathname.endsWith("/resend")) {
      if (failing) await fulfillJson(route, { error: "Servicio no disponible" }, 503);
      else if (url.pathname.endsWith("/pdf")) await route.fulfill({ status: 200, contentType: "application/pdf", body: "%PDF-" });
      else await fulfillJson(route, { ok: true });
      return true;
    }
    return false;
  });
  const notice = page.locator(".toast");
  const pdf = page.getByRole("button", { name: "PDF", exact: true });
  await pdf.click();
  await expect(notice).toHaveText("Servicio no disponible");
  await page.waitForTimeout(7000);
  await expect(notice).toHaveText("Servicio no disponible");
  await notice.click();
  await expect(notice).toHaveCount(0);

  // The same action, done, takes down the failure it reported.
  await pdf.click();
  await expect(notice).toHaveText("Servicio no disponible");
  failing = false;
  await pdf.click();
  await expect(notice).toHaveCount(0);

  await page.getByRole("button", { name: "Reenviar correo" }).click();
  await expect(notice).toHaveText("Correo reenviado");
  await expect(notice.locator("svg")).toHaveCount(0);
  await page.waitForTimeout(4000);
  await expect(notice).toBeVisible();
  await expect(notice).toHaveCount(0, { timeout: 4000 });
});

test("shows a CDE's new state when it changed while its receipt was being resent", async ({ page }) => {
  const message = "MH rechazó el CDE mientras se preparaba el correo. El comprobante no se envió.";
  let document = listedDocument(1, {
    status: "SIGNED", transmission_deferred_at: "2026-08-01T16:00:00.000Z", sello_recibido: null, mh_estado: null, accepted_at: null
  });
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname === "/api/documents") {
      await fulfillJson(route, { documents: [document], hasMore: false, nextCursor: null, limit: 50 });
      return true;
    }
    if (url.pathname === "/api/documents/dte_01/resend") {
      document = { ...document, status: "REJECTED", transmission_deferred_at: null, mh_estado: "RECHAZADO" };
      await fulfillJson(route, { error: "receipt_superseded", message }, 409);
      return true;
    }
    if (url.pathname === "/api/documents/dte_01") {
      await fulfillJson(route, { donorDataVerified: false, receiptEmailDelivery: null, fiscalReconciliation: null, audit: [] });
      return true;
    }
    return false;
  });
  const row = page.getByRole("table").locator("tbody tr").first();
  await expect(row).toContainText("EN TRÁMITE");
  await row.click();

  await page.getByRole("button", { name: "Reenviar correo" }).click();

  await expect(page.getByText(message)).toBeVisible();
  await expect(row).toContainText("RECHAZADO");
});

for (const [status, button, toast] of [
  ["ACCEPTED", "Reenviar correo", "Correo reenviado"],
  ["INVALIDATED", "Reenviar aviso", "Aviso reenviado"]
]) {
  test(`says "${toast}" after a resend for a CDE that is ${status}`, async ({ page }) => {
    await installOwnerAdmin(page, async (route, url) => {
      if (url.pathname === "/api/documents") {
        await fulfillJson(route, { documents: [listedDocument(1, { status })], hasMore: false, nextCursor: null, limit: 50 });
        return true;
      }
      if (url.pathname === "/api/documents/dte_01/resend") {
        await fulfillJson(route, { ok: true });
        return true;
      }
      if (url.pathname === "/api/documents/dte_01") {
        await fulfillJson(route, { donorDataVerified: false, receiptEmailDelivery: null, fiscalReconciliation: null, audit: [] });
        return true;
      }
      return false;
    });
    await page.getByRole("table").locator("tbody tr").first().click();
    await page.getByRole("button", { name: button, exact: true }).click();
    await expect(page.locator(".toast")).toContainText(toast);
  });
}

for (const section of ["Documentos", "Fallos"]) {
  test(`says why Cargar más failed in ${section}, and returns to sign-in when the session expired`, async ({ page }) => {
    let failure = 503;
    await installOwnerAdmin(page, async (route, url) => {
      if (url.pathname !== "/api/documents") return false;
      const older = url.searchParams.has("cursor");
      if (older && failure) {
        await fulfillJson(route, { error: "Documentos no disponible" }, failure);
      } else {
        await fulfillJson(route, { documents: [listedDocument(older ? 2 : 1)], hasMore: true, nextCursor: "older", limit: 50 });
      }
      return true;
    });
    await openView(page, section);
    const more = page.getByRole("button", { name: "Cargar más" });
    await more.click();
    await expect(page.locator(".toast")).toContainText("Documentos no disponible");
    // What was on screen stays, and the page can be asked for again.
    await expect(page.getByText("Mostrando 1 CDE")).toBeVisible();

    // The notice stays until it is dismissed. A page that did load takes it down.
    failure = 0;
    await more.click();
    await expect(page.getByText("Mostrando 2 CDE")).toBeVisible();
    await expect(page.locator(".toast")).toHaveCount(0, { timeout: 2000 });

    failure = 401;
    await more.click();
    await expect(page.getByText("Su sesión expiró. Inicie sesión de nuevo.")).toBeVisible();
  });
}

// What a Consulta user may not do is off, whatever the CDE's state. The Worker refuses it too:
// `routeEntries.test.ts`.
for (const role of ["OPERATOR", "VIEWER"]) {
  test(`offers ${role} the actions the role and each CDE's state allow`, async ({ page }) => {
    const documents = DOCUMENT_ACTION_STATES.map((row, index) => ({
      ...listedDocument(1), ...row.document, id: `dte_${index}`, codigo_generacion: `state-${index}`,
      numero_control: `DTE-15-M001P004-${String(index).padStart(15, "0")}`
    }));
    let receiptEmailDelivery: Record<string, unknown> | null = null;
    await installOwnerAdmin(page, async (route, url) => {
      if (url.pathname === "/api/documents") {
        await fulfillJson(route, { documents, hasMore: false, nextCursor: null, limit: 50 });
        return true;
      }
      if (/^\/api\/documents\/dte_\d+$/.test(url.pathname)) {
        await fulfillJson(route, { donorDataVerified: false, receiptEmailDelivery, fiscalReconciliation: null, audit: [] });
        return true;
      }
      return false;
    });
    await page.addInitScript((user) => localStorage.setItem("diezmos_user", JSON.stringify(user)), { ...OWNER, role });
    await page.reload();

    const rows = page.getByRole("table").locator("tbody tr");
    await expect(rows).toHaveCount(documents.length);
    const panel = page.locator(".detail-panel");
    const mayAct = role === "OPERATOR";
    const offered = async (name: string) => {
      const button = panel.getByRole("button", { name, exact: true });
      if (!mayAct) await expect(button).toHaveAccessibleDescription(/^Su rol \(Consulta\) solo permite/);
      return button.isEnabled();
    };
    for (const [index, { state, document, resend, retry, invalidate }] of DOCUMENT_ACTION_STATES.entries()) {
      await rows.nth(index).click();
      await expect(panel).toContainText(documents[index].numero_control);
      const shown = {
        resend: await offered(document.status === "INVALIDATED" ? "Reenviar aviso" : "Reenviar correo"),
        retry: document.status === "REJECTED" ? "replaced by the correction" : await offered("Reintentar DTE"),
        invalidate: await offered("Invalidar")
      };
      expect(shown, state).toEqual({
        resend: mayAct && resend === "allowed",
        retry: document.status === "REJECTED" ? "replaced by the correction" : mayAct && retry === "allowed",
        invalidate: mayAct && invalidate === "allowed"
      });
      if (document.status === "REJECTED" && !document.fiscal_operation_claim_id) {
        expect(await offered("Corregir y reintentar"), state).toBe(mayAct);
      }
    }

    receiptEmailDelivery = { status: "FAILED", outcomeClass: "NOT_SENT", failureCode: null, retrySafe: true, requiresReview: false, attemptNo: 1, occurredAt: "2026-08-01T15:00:00.000Z" };
    await rows.nth(DOCUMENT_ACTION_STATES.findIndex((row) => row.document.status === "ACCEPTED" && row.resend === "allowed")).click();
    await expect(panel).toContainText("Falló el envío del correo");
    expect(await offered("Reenviar ahora")).toBe(mayAct);

    await expect(panel.getByRole("button", { name: "Editar correo de envío" })).toHaveCount(mayAct ? 1 : 0);
    await expect(panel.getByRole("button", { name: "PDF" })).toBeEnabled();
    await expect(panel.getByRole("button", { name: "JSON" })).toBeEnabled();
    await expect(panel.getByText("Su rol (Consulta)")).toHaveCount(mayAct ? 0 : 1);
  });
}

test("lists each CDE as a card on a phone, without sideways scrolling", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installDocumentList(page);

  const table = page.getByRole("table");
  const firstRow = table.locator("tbody tr").first();
  await firstRow.scrollIntoViewIfNeeded();
  const overflow = await table.evaluate((element) => {
    const scroller = element.parentElement as HTMLElement;
    return scroller.scrollWidth - scroller.clientWidth;
  });
  expect(overflow).toBeLessThanOrEqual(1);
  for (const text of ["ACEPTADO", "Donante Ejemplo 01", "$25.00", "01/08/2026"]) {
    await expect(firstRow.getByText(text, { exact: true })).toBeInViewport();
  }
  await expect(table.getByRole("columnheader", { name: "Donante" })).toHaveCount(1);

  // The status filter and the refresh button share a row under the search box.
  const filter = await page.getByLabel("Estado del documento").boundingBox();
  const refresh = await page.getByTitle("Actualizar").boundingBox();
  expect(Math.abs((filter?.y ?? 0) + (filter?.height ?? 0) / 2 - ((refresh?.y ?? 100) + (refresh?.height ?? 0) / 2))).toBeLessThanOrEqual(2);
});

function auditEntry(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    actor_type: "USER",
    actor_id: "owner",
    action: "DTE_ACCEPTED",
    entity_type: "dte_document",
    entity_id: id,
    summary: `Registro ${id}`,
    metadata_json: "{}",
    created_at: "2026-08-01T15:00:00.000Z",
    actor_name: "Propietario Ejemplo",
    actor_email: "owner@example.org",
    actor_ip: null,
    actor_context: null,
    ...overrides
  };
}

test("pages and filters Auditoría, and shows who acted and from where", async ({ page }) => {
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname !== "/api/audit") return false;
    if (url.searchParams.get("cursor") === "2026-08-01|audit_2") {
      await fulfillJson(route, { audit: [auditEntry("audit_3")], nextCursor: null });
      return true;
    }
    await fulfillJson(route, {
      audit: [
        auditEntry("audit_1", {
          actor_ip: "203.0.113.7",
          actor_context: JSON.stringify({ city: "San Salvador", asOrganization: "Proveedor Ejemplo", userAgent: "Navegador de prueba" })
        }),
        auditEntry("audit_2", { actor_type: "SYSTEM", actor_id: null, actor_name: null, actor_email: null })
      ],
      nextCursor: "2026-08-01|audit_2"
    });
    return true;
  });
  await openView(page, "Auditoría");

  const first = page.getByRole("row").filter({ hasText: "Registro audit_1" });
  await expect(first).toContainText("Propietario Ejemplo");
  await expect(first).toContainText("203.0.113.7");
  await first.getByRole("button", { name: "Ver contexto" }).click();
  const context = page.locator(".audit-context-grid");
  await expect(context).toContainText("San Salvador");
  await expect(context).toContainText("Proveedor Ejemplo");
  await expect(context.getByTitle("Navegador de prueba")).toBeVisible();

  await page.getByRole("button", { name: "Cargar más" }).click();
  await expect(page.getByText("3 registros cargados.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Cargar más" })).toHaveCount(0);
  await page.getByLabel("Filtrar auditoría").fill("audit_3");
  await expect(page.getByText("1 de 3 registros cargados coinciden con el filtro.")).toBeVisible();
  await expect(first).toHaveCount(0);
});

test("drops an older Auditoría page that arrives after a refresh", async ({ page }) => {
  let releaseOlder = () => {};
  const older = new Promise<void>((resolve) => { releaseOlder = resolve; });
  let firstPages = 0;
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname !== "/api/audit") return false;
    if (url.searchParams.get("cursor")) {
      await older;
      await fulfillJson(route, { audit: [auditEntry("audit_old")], nextCursor: null });
      return true;
    }
    firstPages += 1;
    await fulfillJson(route, { audit: [auditEntry(`audit_page_${firstPages}`)], nextCursor: "older" });
    return true;
  });
  try {
    await openView(page, "Auditoría");
    await page.getByRole("button", { name: "Cargar más" }).click();
    await page.getByRole("button", { name: "Actualizar" }).click();
    await expect(page.getByText("Registro audit_page_2")).toBeVisible();
    const late = page.waitForResponse((response) => response.url().includes("cursor=older"));
    releaseOlder();
    await (await late).finished();
    await settleFrames(page);
    await expect(page.getByText("1 registros cargados.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Cargar más" })).toBeEnabled();
  } finally {
    releaseOlder();
  }
});

test("offers older Auditoría pages only once the first one has reloaded", async ({ page }) => {
  let releaseReload = () => {};
  const reload = new Promise<void>((resolve) => { releaseReload = resolve; });
  let firstPages = 0;
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname !== "/api/audit") return false;
    if (url.searchParams.get("cursor")) {
      await fulfillJson(route, { audit: [auditEntry("audit_old")], nextCursor: null });
      return true;
    }
    firstPages += 1;
    if (firstPages === 2) await reload;
    await fulfillJson(route, {
      audit: [...(firstPages === 2 ? [auditEntry("audit_new")] : []), auditEntry("audit_1")],
      nextCursor: "older"
    });
    return true;
  });
  const more = page.getByRole("button", { name: "Cargar más" });
  try {
    await openView(page, "Auditoría");
    await expect(more).toBeEnabled();
    await page.getByRole("button", { name: "Actualizar" }).click();
    await expect.poll(() => firstPages).toBe(2);
    await expect(more).toBeDisabled();
    releaseReload();
    await expect(page.getByText("Registro audit_new")).toBeVisible();
    await more.click();
    await expect(page.getByText("3 registros cargados.")).toBeVisible();
  } finally {
    releaseReload();
  }
});

test("shows the Auditoría page that did answer when a later reload fails", async ({ page }) => {
  let releaseFirst = () => {};
  const first = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let asked = 0;
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname !== "/api/audit") return false;
    asked += 1;
    if (asked === 1) {
      await first;
      await fulfillJson(route, { audit: [auditEntry("audit_1")], nextCursor: "older" });
    } else {
      await fulfillJson(route, { error: "Auditoría no disponible" }, 503);
    }
    return true;
  });
  try {
    await openView(page, "Auditoría");
    await expect.poll(() => asked).toBe(1);
    await page.getByRole("button", { name: "Actualizar" }).click();
    await expect(page.locator(".toast")).toContainText("Auditoría no disponible");
    releaseFirst();
    await expect(page.getByText("Registro audit_1")).toBeVisible();
    await expect(page.getByRole("button", { name: "Cargar más" })).toBeEnabled();
  } finally {
    releaseFirst();
  }
});

test("loads Auditoría while Documentos fails, and reports its own failures", async ({ page }) => {
  let auditStatus = 200;
  let documentsFail = false;
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname === "/api/documents" && documentsFail) {
      await fulfillJson(route, { error: "Documentos no disponible" }, 503);
      return true;
    }
    if (url.pathname !== "/api/audit") return false;
    await fulfillJson(
      route,
      auditStatus === 200 ? { audit: [auditEntry("audit_1")], nextCursor: null } : { error: "Auditoría no disponible" },
      auditStatus
    );
    return true;
  });
  documentsFail = true;
  await openView(page, "Auditoría");
  await expect(page.getByText("Registro audit_1")).toBeVisible();

  auditStatus = 500;
  await page.getByRole("button", { name: "Actualizar" }).click();
  await expect(page.locator(".toast")).toContainText("Auditoría no disponible");
  await expect(page.getByText("Registro audit_1")).toBeVisible();

  auditStatus = 401;
  await page.getByRole("button", { name: "Actualizar" }).click();
  await expect(page.getByText("Su sesión expiró. Inicie sesión de nuevo.")).toBeVisible();
});

test("does not report a failed Auditoría load once the operator has left the section", async ({ page }) => {
  let asked = false;
  let releaseFailure = () => {};
  const failure = new Promise<void>((resolve) => { releaseFailure = resolve; });
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname !== "/api/audit") return false;
    asked = true;
    await failure;
    await fulfillJson(route, { error: "Fallo tardío" }, 503);
    return true;
  });
  try {
    await openView(page, "Auditoría");
    await expect.poll(() => asked).toBe(true);
    await openView(page, "Analítica");
    const late = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/audit");
    releaseFailure();
    await (await late).finished();
    await settleFrames(page);
    expect(await page.getByText("Fallo tardío").count()).toBe(0);
  } finally {
    releaseFailure();
  }
});

test("keeps the Auditoría filter between sections and forgets the section with the account", async ({ page }) => {
  let secondAccount = false;
  let releaseNext = () => {};
  const nextAnswer = new Promise<void>((resolve) => { releaseNext = resolve; });
  await installOwnerAdmin(page, async (route, url) => {
    if (await answerAccountSwitch(route, url)) return true;
    if (url.pathname !== "/api/audit") return false;
    if (secondAccount) await nextAnswer;
    await fulfillJson(route, { audit: [auditEntry("audit_1")], nextCursor: null });
    return true;
  });
  const filter = page.getByLabel("Filtrar auditoría");
  try {
    await openView(page, "Auditoría");
    await filter.fill("audit_1");
    await openView(page, "Analítica");
    await openView(page, "Auditoría");
    await expect(filter).toHaveValue("audit_1");
    await expect(page.getByText("Registro audit_1")).toBeVisible();

    secondAccount = true;
    await switchAccount(page);
    await openView(page, "Auditoría");
    await expect(filter).toHaveValue("");
    await expect(page.getByText("0 registros cargados.")).toBeVisible();
    releaseNext();
    await expect(page.getByText("Registro audit_1")).toBeVisible();
  } finally {
    releaseNext();
  }
});

test("keeps Auditoría rows even and the pointer for rows that open something", async ({ page }) => {
  const entry = (id: string, ip: string | null) => ({
    id,
    actor_type: ip ? "USER" : "SYSTEM",
    actor_id: ip ? "owner" : null,
    action: "DTE_ACCEPTED",
    entity_type: "dte_document",
    entity_id: "dte_01",
    summary: "CDE aceptado por MH",
    metadata_json: "{}",
    created_at: "2026-08-01T15:00:00.000Z",
    actor_name: ip ? "Propietario Ejemplo" : null,
    actor_email: ip ? "owner@example.org" : null,
    actor_ip: ip,
    actor_context: null
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname !== "/api/audit") return false;
    await fulfillJson(route, { audit: [entry("audit_1", "203.0.113.7"), entry("audit_2", null)], nextCursor: null });
    return true;
  });
  await openView(page, "Auditoría");

  const table = page.getByRole("table");
  const rows = table.locator("tbody tr");
  await expect(rows).toHaveCount(2);
  const [withContext, withoutContext] = await rows.evaluateAll((elements) =>
    elements.map((element) => element.getBoundingClientRect().height)
  );
  expect(Math.abs(withContext - withoutContext)).toBeLessThanOrEqual(1);
  expect(await rows.first().evaluate((element) => getComputedStyle(element).cursor)).not.toBe("pointer");
  expect(
    await table.getByRole("columnheader", { name: "Fecha" }).evaluate((element) => getComputedStyle(element).textAlign)
  ).toBe("right");
});

test("labels every CDE rápido field and lays the form out in even rows at each width", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await installOwnerAdmin(page);

  const form = page.getByRole("region", { name: "CDE rápido" });
  await form.getByLabel("Departamento del donante").selectOption({ label: "San Salvador" });

  const names = [
    "Monto", "Nombre o razón social", "Tipo de documento", "Documento", "Teléfono",
    "Correo", "Dirección", "Departamento", "Municipio", "Distrito",
    "Canal de pago", "Referencia del pago", "Código de autorización"
  ];
  const labels = form.locator("label");
  const captions = labels.locator("> span:first-child");
  await expect(captions).toHaveText(names);
  for (const caption of await captions.all()) await expect(caption).toBeVisible();
  expect(await form.locator("input, select").evaluateAll((controls) => controls.every((control) => control.closest("label") !== null))).toBe(true);

  const rows = async () =>
    new Set(await labels.evaluateAll((elements) => elements.map((element) => Math.round(element.getBoundingClientRect().top)))).size;
  expect(await rows()).toBe(3);

  await page.setViewportSize({ width: 1024, height: 900 });
  expect(await rows()).toBe(5);

  await page.setViewportSize({ width: 390, height: 900 });
  expect(await rows()).toBe(names.length);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});

test("labels the user creation fields and lines the button up with them", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await installOwnerAdmin(page);
  await openView(page, "Usuarios");

  const form = page.locator(".user-create");
  for (const name of ["Nombre", "Correo", "Rol", "Contraseña inicial"]) {
    await expect(form.getByText(name, { exact: true })).toBeVisible();
  }
  const bottoms = await form.locator("input, select, button.primary").evaluateAll((controls) =>
    controls.map((control) => Math.round(control.getBoundingClientRect().bottom))
  );
  expect(Math.max(...bottoms) - Math.min(...bottoms)).toBeLessThanOrEqual(1);

  await page.setViewportSize({ width: 1024, height: 900 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});

test("keeps what an operator must act on after an invalidation and a check of a backup", async ({ page }) => {
  let answer: Record<string, unknown> = { error: "Hacienda no respondió" };
  let status = 503;
  let intact = false;
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname === "/api/documents") {
      await fulfillJson(route, { documents: [listedDocument(1)], hasMore: false, nextCursor: null, limit: 50 });
    } else if (url.pathname.endsWith("/invalidate")) {
      await fulfillJson(route, answer, status);
    } else if (url.pathname === "/api/admin/backups") {
      await fulfillJson(route, { months: [{ month: "2026-07", status: "archivado", exportedAt: "2026-08-01T07:00:00.000Z", totalRows: 1, tables: [] }] });
    } else if (url.pathname.endsWith("/verify")) {
      await fulfillJson(route, { month: "2026-07", ok: intact, files: [] });
    } else return false;
    return true;
  });
  const notice = page.locator(".toast");
  const invalidate = async () => {
    await page.getByRole("button", { name: "Invalidar", exact: true }).click();
    await page.getByRole("dialog").locator("textarea").fill("Donación de prueba");
    await page.getByRole("button", { name: "Confirmar invalidación" }).click();
  };
  await invalidate();
  // The dialog stays open to try again, and does not cover why it failed.
  await expect(notice).toHaveText("Hacienda no respondió");
  await expect(page.getByRole("dialog")).toBeVisible();
  await notice.click({ timeout: 3000 });
  await expect(notice).toHaveCount(0);
  await page.getByRole("button", { name: "Cancelar" }).click();

  status = 200;
  answer = { accepted: true, emailSent: false, emailError: "buzón lleno" };
  await invalidate();
  await expect(notice).toContainText("falló el correo: buzón lleno");
  await expectStays(page);
  answer = { accepted: true, emailSent: true };
  await invalidate();
  await expect(notice).toContainText("Aviso enviado por correo");
  await expect(notice.locator("svg")).toHaveCount(0);

  await openView(page, "Exportar");
  const verify = page.getByRole("button", { name: "Verificar", exact: true });
  await verify.click();
  await expect(notice).toContainText("se detectaron discrepancias");
  await expectStays(page);
  intact = true;
  await verify.click();
  await expect(notice).toContainText("íntegro");
  await expect(notice.locator("svg")).toHaveCount(0);
});

test("does not dispatch user creation until name and a valid email are present", async ({ page }) => {
  const harness = await installOwnerAdmin(page);
  await openView(page, "Usuarios");

  await page.getByLabel("Contraseña inicial").fill("Fresh#Pass2026");
  await page.getByRole("button", { name: "Crear usuario" }).click();
  await expect(page.getByRole("status")).toContainText("Ingrese nombre y correo del usuario");
  await expectStays(page);
  expect(harness.createdUsers).toHaveLength(0);

  await page.getByLabel("Nombre").fill("Fresh User");
  await page.getByLabel("Correo").fill("not-an-email");
  await page.getByRole("button", { name: "Crear usuario" }).click();
  await expect(page.getByRole("status")).toContainText("Ingrese un correo válido");
  await expectStays(page);
  expect(harness.createdUsers).toHaveLength(0);
});

test("keeps native F960 date inputs controlled and blocks a reversed range before download", async ({ page }) => {
  const harness = await installOwnerAdmin(page);
  await openView(page, "Exportar");

  const start = page.getByLabel("Desde");
  const end = page.getByLabel("Hasta");
  await start.fill("2026-08-09");
  await end.fill("2026-08-01");
  await expect(start).toHaveValue("2026-08-09");
  await expect(end).toHaveValue("2026-08-01");
  await expect(page.getByRole("status")).toContainText("Revise el rango de fechas");

  await page.getByRole("button", { name: "Descargar CSV" }).click();
  await expect(page.getByRole("status")).toContainText("Revise el rango de fechas");
  expect(harness.f960Downloads).toHaveLength(0);

  // It asks for something: it stays until that is done.
  await page.waitForTimeout(7000);
  await expect(page.getByRole("status")).toContainText("Revise el rango de fechas");
  await end.fill("2026-08-09");
  await expect(page.getByRole("status")).toHaveText("");
});

test.describe("near midnight on 31 December", () => {
  for (const { zone, at, year, today, month } of [
    { zone: "Europe/Madrid", at: "2027-01-01T03:00:00.000Z", year: 2026, today: "2026-12-31", month: "2026-12-01" },
    { zone: "America/Los_Angeles", at: "2027-01-01T07:00:00.000Z", year: 2027, today: "2027-01-01", month: "2027-01-01" }
  ]) {
    test.describe(zone, () => {
      test.use({ timezoneId: zone });
      test(`Exportar goes by El Salvador's ${today}`, async ({ page }) => {
        const contacts: URL[] = [];
        const annual: string[] = [];
        await installOwnerAdmin(page, async (route, url) => {
          if (url.pathname === "/api/exports/contacts") {
            contacts.push(url);
            await route.fulfill({ status: 200, contentType: "text/csv", body: "nombre" });
            return true;
          }
          if (url.pathname.endsWith("/annual")) annual.push(`${url.pathname}?${url.searchParams.get("year")}`);
          return false;
        });
        await page.clock.setFixedTime(new Date(at));
        await page.reload();
        await openView(page, "Exportar");
        await expect(page.getByLabel("Desde", { exact: true }).first()).toHaveValue(month);
        await expect(page.getByLabel("Hasta", { exact: true }).first()).toHaveValue(today);

        const pickers = page.locator("select").filter({ has: page.locator(`option[value="${year}"]`) });
        await expect(pickers).toHaveCount(2);
        for (const picker of await pickers.all()) {
          await expect(picker).toHaveValue(String(year));
          await expect(picker.locator("option")).toHaveText([0, 1, 2, 3].map((back) => String(year - back)));
        }
        await expect.poll(() => [...new Set(annual)].sort()).toEqual([
          `/api/certificates/annual?${year}`, `/api/statements/stripe/annual?${year}`
        ]);

        const period = page.locator("select").filter({ has: page.locator('option[value="esteAno"]') });
        for (const [preset, expected] of [["esteAno", year], ["anioAnterior", year - 1]] as const) {
          await period.selectOption(preset);
          await page.getByRole("button", { name: "Descargar contactos" }).click();
          await expect.poll(() => contacts.at(-1)?.searchParams.get("from")).toBe(`${expected}-01-01`);
          expect(contacts.at(-1)?.searchParams.get("to")).toBe(`${expected}-12-31`);
        }
      });
    });
  }
});

test("returns to sign-in when a download finds the session expired", async ({ page }) => {
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname !== "/api/exports/f960.csv") return false;
    await fulfillJson(route, { error: "Authentication required" }, 401);
    return true;
  });
  await openView(page, "Exportar");
  await page.getByLabel("Desde").fill("2026-08-01");
  await page.getByLabel("Hasta").fill("2026-08-09");

  await page.getByRole("button", { name: "Descargar CSV" }).click();

  await expect(page.getByText("Su sesión expiró. Inicie sesión de nuevo.")).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("diezmos_token"))).toBeNull();
});

test("uses neutral placeholders and empty-draft branding previews", async ({ page }) => {
  await installOwnerAdmin(page);
  await openView(page, "Configuración");
  await page.getByRole("button", { name: /^Marca/ }).click();

  const organization = page.getByLabel("Nombre de la organización");
  const supportEmail = page.getByLabel("Correo de soporte");
  await organization.fill("");
  await supportEmail.fill("");

  await expect(organization).toHaveAttribute("placeholder", "Nombre de su organización");
  await expect(supportEmail).toHaveAttribute("placeholder", "soporte@su-dominio.org");
  await expect(page.locator(".branding-preview-email-name")).toHaveText("Su organización");
  await expect(page.locator(".branding-preview-email-footer")).toHaveText("Correo de soporte");
  await expect(page.locator(".branding-preview-donor-mark")).toHaveText("Su organización");
  await expect(page.getByText(/ExamplePerson1|legacy-contact-1@example\.com/)).toHaveCount(0);
});

test("keeps the accent colour value readable beside its swatch", async ({ page }) => {
  await installOwnerAdmin(page);
  await openView(page, "Configuración");
  await page.getByRole("button", { name: /^Marca/ }).click();

  const [swatch, value, row] = await Promise.all([
    page.getByLabel("Selector de color de acento").boundingBox(),
    page.getByLabel("Color de acento en formato hexadecimal").boundingBox(),
    page.locator(".branding-color-row").boundingBox()
  ]);

  expect(swatch!.width).toBeLessThanOrEqual(60);
  expect(value!.width).toBeGreaterThanOrEqual(120);
  expect(value!.x + value!.width).toBeLessThanOrEqual(row!.x + row!.width + 1);
});

const STRIPE_ORGANIZATION = {
  legalName: "Friends of Example Church, Inc.",
  ein: "12-3456789",
  timeZone: "America/New_York",
  organizationPhone: "+1 555 010 0100",
  organizationWebsite: "https://example.org",
  organizationMailingAddress: "100 Test Avenue\nNew York, NY 10001, USA",
  signerName: "Test Signer",
  signerTitle: "Treasurer"
};

function stripeSettings(mode = "Pruebas") {
  return {
    stripe: {
      credentials: { label: "Stripe EE. UU.", ready: true, items: [] },
      operational: { appEnv: "staging", mode, mockMode: false, localProxyConfigured: false },
      configuration: STRIPE_ORGANIZATION,
      webhookHealth: { state: "none", label: "Sin eventos recibidos" }
    }
  };
}

// A Worker that can store credentials, with a U.S. organization on record.
async function answerWritableSettings(route: Route, url: URL): Promise<boolean> {
  if (route.request().method() !== "GET") return false;
  if (url.pathname === "/api/credentials") {
    await fulfillJson(route, {
      credentials: {
        target: { appEnv: "staging", scriptName: "staging-worker", writerConfigured: true, writerMissing: [] },
        groups: {},
        certificateExpiresAt: null,
        stripeOperational: { appEnv: "staging", mode: "Pruebas", mockMode: false, localProxyConfigured: false }
      }
    });
    return true;
  }
  if (url.pathname === "/api/settings/stripe") {
    await fulfillJson(route, stripeSettings());
    return true;
  }
  return false;
}

async function openSettings(page: Page, section: RegExp): Promise<void> {
  await page.getByRole("button", { name: section }).click();
}

function stripeModeText(page: Page) {
  return page.locator(".stripe-status-grid > div").filter({ hasText: "Modo Stripe" }).locator("strong");
}

test("keeps what the owner typed in Configuración between sections and forgets it with the account", async ({ page }) => {
  let secondAccount = false;
  let releaseNext = () => {};
  const nextAnswers = new Promise<void>((resolve) => { releaseNext = resolve; });
  await installOwnerAdmin(page, async (route, url) => {
    if (await answerAccountSwitch(route, url)) return true;
    if (url.pathname === "/api/settings/stripe" && route.request().method() === "POST") {
      await fulfillJson(route, { updated: ["STRIPE_US_PHONE"] });
      return true;
    }
    if (secondAccount && (url.pathname === "/api/credentials" || url.pathname.startsWith("/api/settings/"))) await nextAnswers;
    if (url.pathname === "/api/settings/wompi-notifications") {
      await fulfillJson(route, {
        wompiNotifications: {
          emailsNotificacion: secondAccount ? "segunda@example.org" : "primera@example.org",
          telefonosNotificacion: "",
          notificarTransaccionCliente: false
        }
      });
      return true;
    }
    return answerWritableSettings(route, url);
  });
  const restrictedKey = page.getByLabel("Clave restringida");
  const phone = page.getByLabel("Teléfono de la organización");
  const wompiEmails = page.getByLabel("Correos para notificaciones exitosas de Wompi");
  try {
    await openView(page, "Configuración");
    await openSettings(page, /^Wompi/);
    await expect(wompiEmails).toHaveValue("primera@example.org");
    await openSettings(page, /^Stripe EE\. UU\./);
    await expect(stripeModeText(page)).toHaveText("Pruebas");
    await phone.fill("+1 555 020 0200");
    await page.getByRole("button", { name: "Guardar configuración de Stripe" }).click();
    await expect(page.getByRole("status")).toContainText("Configuración de Stripe actualizada: 1");
    await restrictedKey.fill("rk_test_draft_fixture");

    await openView(page, "Analítica");
    await openView(page, "Configuración");
    await openSettings(page, /^Stripe EE\. UU\./);
    await expect(restrictedKey).toHaveValue("rk_test_draft_fixture");
    await expect(phone).toHaveValue("+1 555 020 0200");

    secondAccount = true;
    await switchAccount(page);
    await openView(page, "Configuración");
    await openSettings(page, /^Wompi/);
    await expect(wompiEmails).toHaveValue("");
    await openSettings(page, /^Stripe EE\. UU\./);
    await expect(stripeModeText(page)).toHaveText("Sin cargar");
    await expect(restrictedKey).toHaveValue("");
    await expect(phone).toHaveValue("");

    releaseNext();
    await expect(stripeModeText(page)).toHaveText("Pruebas");
    await expect(phone).toHaveValue(STRIPE_ORGANIZATION.organizationPhone);
  } finally {
    releaseNext();
  }
});

test("keeps the year and search of both annual lanes between sections and forgets them with the account", async ({ page }) => {
  await installOwnerAdmin(page, answerAccountSwitch);
  const lanes = ["El Salvador — CDE", "EE. UU. — Stripe"].map((heading) => {
    const panel = page.getByRole("heading", { name: heading }).locator("xpath=ancestor::section[1]");
    return { year: panel.locator("select").first(), search: panel.getByPlaceholder("Buscar donante o correo") };
  });
  await openView(page, "Exportar");
  const thisYear = await lanes[0].year.inputValue();
  const lastYear = String(Number(thisYear) - 1);
  for (const { year, search } of lanes) {
    await year.selectOption(lastYear);
    await search.fill("primera");
  }

  await openView(page, "Analítica");
  await openView(page, "Exportar");
  for (const { year, search } of lanes) {
    await expect(year).toHaveValue(lastYear);
    await expect(search).toHaveValue("primera");
  }

  // Exportar has fields of its own named "Correo", as the sign-in form does.
  await openView(page, "Analítica");
  await switchAccount(page);
  await openView(page, "Exportar");
  for (const { year, search } of lanes) {
    await expect(year).toHaveValue(thisYear);
    await expect(search).toHaveValue("");
  }
});

test("loads Configuración while Documentos fails, and reports its own failures", async ({ page }) => {
  let documentsFail = false;
  let alertStatus = 200;
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname === "/api/documents" && documentsFail) {
      await fulfillJson(route, { error: "Documentos no disponible" }, 503);
      return true;
    }
    if (url.pathname !== "/api/settings/alert-email" || alertStatus === 200) return false;
    await fulfillJson(route, { error: "Configuración no disponible" }, alertStatus);
    return true;
  });
  documentsFail = true;
  await openView(page, "Configuración");
  await openSettings(page, /^Correo/);
  await expect(page.getByLabel("Nombre visible del remitente")).toHaveValue("MISION EXAMPLEORGANIZATION");

  alertStatus = 500;
  await page.getByTitle("Actualizar", { exact: true }).click();
  await expect(page.locator(".toast")).toContainText("Configuración no disponible");
  await expect(page.getByLabel("Nombre visible del remitente")).toHaveValue("MISION EXAMPLEORGANIZATION");

  alertStatus = 401;
  await page.getByTitle("Actualizar", { exact: true }).click();
  await expect(page.getByText("Su sesión expiró. Inicie sesión de nuevo.")).toBeVisible();
});

test("drops a settings load that arrives after a newer one", async ({ page }) => {
  let reads = 0;
  let releaseOlder = () => {};
  const older = new Promise<void>((resolve) => { releaseOlder = resolve; });
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname !== "/api/settings/alert-email") return false;
    reads += 1;
    if (reads === 2) await older;
    await fulfillJson(route, { alertEmail: "guardado@example.org" });
    return true;
  });
  const alertEmails = page.getByLabel("Correos para avisos operativos");
  try {
    await openView(page, "Configuración");
    await openSettings(page, /^Correo/);
    await expect(alertEmails).toHaveValue("guardado@example.org");
    await page.getByTitle("Actualizar", { exact: true }).click();
    await expect.poll(() => reads).toBe(2);
    await openView(page, "Analítica");
    const reloaded = page.waitForResponse((response) => response.url().endsWith("/api/settings/alert-email"));
    await openView(page, "Configuración");
    await (await reloaded).finished();
    await openSettings(page, /^Correo/);
    await settleFrames(page);
    await alertEmails.fill("sin-guardar@example.org");

    const late = page.waitForResponse((response) => response.url().endsWith("/api/settings/alert-email"));
    releaseOlder();
    await (await late).finished();
    await settleFrames(page);
    await expect(alertEmails).toHaveValue("sin-guardar@example.org");
  } finally {
    releaseOlder();
  }
});

test("fills Configuración from the load that did answer when a later one fails", async ({ page }) => {
  let reads = 0;
  let releaseFirst = () => {};
  const first = new Promise<void>((resolve) => { releaseFirst = resolve; });
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname !== "/api/settings/alert-email") return false;
    reads += 1;
    if (reads === 1) {
      await first;
      await fulfillJson(route, { alertEmail: "guardado@example.org" });
    } else {
      await fulfillJson(route, { error: "Configuración no disponible" }, 503);
    }
    return true;
  });
  try {
    await openView(page, "Configuración");
    await openSettings(page, /^Correo/);
    await expect.poll(() => reads).toBe(1);
    await page.getByTitle("Actualizar", { exact: true }).click();
    await expect(page.locator(".toast")).toContainText("Configuración no disponible");
    releaseFirst();
    await expect(page.getByLabel("Correos para avisos operativos")).toHaveValue("guardado@example.org");
    await expect(page.getByLabel("Nombre visible del remitente")).toHaveValue("MISION EXAMPLEORGANIZATION");
  } finally {
    releaseFirst();
  }
});

test("keeps what the owner typed when an older settings load answers after a newer one failed", async ({ page }) => {
  let reads = 0;
  let releaseFirst = () => {};
  const first = new Promise<void>((resolve) => { releaseFirst = resolve; });
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname !== "/api/settings/wompi-notifications") return false;
    reads += 1;
    if (reads === 1) {
      await first;
      await fulfillJson(route, {
        wompiNotifications: {
          emailsNotificacion: "guardado@example.org",
          telefonosNotificacion: "70000001",
          notificarTransaccionCliente: false
        }
      });
    } else {
      await fulfillJson(route, { error: "Configuración no disponible" }, 503);
    }
    return true;
  });
  const emails = page.getByLabel("Correos para notificaciones exitosas de Wompi");
  const alertEmails = page.getByLabel("Correos para avisos operativos");
  try {
    await openView(page, "Configuración");
    await expect.poll(() => reads).toBe(1);
    await openView(page, "Analítica");
    await openView(page, "Configuración");
    await expect(page.locator(".toast")).toContainText("Configuración no disponible");
    await openSettings(page, /^Correo/);
    await alertEmails.fill("avisos-nuevos@example.org");
    await openSettings(page, /^Wompi/);
    await emails.fill("nuevo@example.org");
    releaseFirst();
    // What the owner has not touched still takes the saved value.
    await expect(page.getByLabel("Celulares para SMS exitosos de Wompi")).toHaveValue("70000001");
    await expect(emails).toHaveValue("nuevo@example.org");
    await openSettings(page, /^Correo/);
    await expect(alertEmails).toHaveValue("avisos-nuevos@example.org");
  } finally {
    releaseFirst();
  }
});

for (const moment of ["the first load", "a reload"]) {
  test(`keeps what the owner typed in Configuración while ${moment} was pending`, async ({ page }) => {
    const heldRead = moment === "a reload" ? 2 : 1;
    let reads = 0;
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    await installOwnerAdmin(page, async (route, url) => {
      if (url.pathname !== "/api/settings/wompi-notifications") return false;
      reads += 1;
      const read = reads;
      if (read === heldRead) await held;
      await fulfillJson(route, {
        wompiNotifications: {
          emailsNotificacion: "guardado@example.org",
          telefonosNotificacion: `7000000${read}`,
          notificarTransaccionCliente: false
        }
      });
      return true;
    });
    const emails = page.getByLabel("Correos para notificaciones exitosas de Wompi");
    const phones = page.getByLabel("Celulares para SMS exitosos de Wompi");
    const refresh = page.getByTitle("Actualizar", { exact: true });
    try {
      await openView(page, "Configuración");
      await openSettings(page, /^Wompi/);
      if (heldRead === 2) {
        await expect(emails).toHaveValue("guardado@example.org");
        await refresh.click();
      }
      await expect.poll(() => reads).toBe(heldRead);
      await emails.fill("nuevo@example.org");
      await phones.fill("7");
      await phones.fill(heldRead === 2 ? "70000001" : "");
      release();
      // What the owner has not touched, or put back, takes the saved value.
      await expect(phones).toHaveValue(`7000000${heldRead}`);
      await expect(emails).toHaveValue("nuevo@example.org");
      // A load asked for after the edit still fills every field.
      await refresh.click();
      await expect(phones).toHaveValue(`7000000${heldRead + 1}`);
      await expect(emails).toHaveValue("guardado@example.org");
    } finally {
      release();
    }
  });
}

test("fills a Configuración field put back to its saved value while a reload was pending", async ({ page }) => {
  let revised = false;
  let asked = false;
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const template = (text: string) => ({
    emailTemplates: {
      definitions: [{
        type: "dteReceipt", scope: "SV_CDE", label: "Envío de comprobante", description: "Correo con el CDE.",
        defaultSubject: "Comprobante", defaultBody: "Cuerpo", placeholders: []
      }],
      placeholders: [],
      templates: { dteReceipt: { subject: `Asunto ${text}`, body: `Cuerpo ${text}` } }
    }
  });
  await installOwnerAdmin(page, async (route, url) => {
    const saved = revised ? "ajeno" : "guardado";
    const answers: Record<string, unknown> = {
      "/api/settings/email-sender": {
        emailSender: { senderName: `Remitente ${saved}`, senderAddress: "envios@example.org", replyToAddress: `${saved}@example.org` }
      },
      "/api/settings/wompi-notifications": {
        wompiNotifications: {
          emailsNotificacion: `wompi-${saved}@example.org`,
          telefonosNotificacion: revised ? "70000002" : "70000001",
          notificarTransaccionCliente: revised
        }
      },
      "/api/settings/alert-email": { alertEmail: `avisos-${saved}@example.org` },
      "/api/settings/email-templates": template(saved)
    };
    if (!(url.pathname in answers)) return false;
    if (revised) {
      asked = true;
      await held;
    }
    await fulfillJson(route, answers[url.pathname]);
    return true;
  });
  const sections = [
    {
      open: /^Correo/,
      fields: [
        { field: page.getByLabel("Nombre visible del remitente"), saved: "Remitente guardado", now: "Remitente ajeno" },
        { field: page.getByLabel("Correo para recibir respuestas (Reply-To)"), saved: "guardado@example.org", now: "ajeno@example.org" },
        { field: page.getByLabel("Correos para avisos operativos"), saved: "avisos-guardado@example.org", now: "avisos-ajeno@example.org" }
      ]
    },
    {
      open: /^Plantillas/,
      fields: [
        { field: page.getByLabel("Asunto — Envío de comprobante"), saved: "Asunto guardado", now: "Asunto ajeno" },
        { field: page.getByLabel("Cuerpo del correo — Envío de comprobante"), saved: "Cuerpo guardado", now: "Cuerpo ajeno" }
      ]
    },
    {
      open: /^Wompi/,
      fields: [
        { field: page.getByLabel("Correos para notificaciones exitosas de Wompi"), saved: "wompi-guardado@example.org", now: "wompi-ajeno@example.org" },
        { field: page.getByLabel("Celulares para SMS exitosos de Wompi"), saved: "70000001", now: "70000002" }
      ]
    }
  ];
  // The template body is an editable element, not a form field.
  const expectText = (field: Locator, text: string) =>
    expect.poll(() => field.evaluate((element) => (element as HTMLInputElement).value ?? element.textContent)).toBe(text);
  const notifyDonor = page.getByRole("checkbox");
  try {
    await openView(page, "Configuración");
    await openSettings(page, /^Correo/);
    await expect(sections[0].fields[0].field).toHaveValue("Remitente guardado");
    revised = true;
    await page.getByTitle("Actualizar", { exact: true }).click();
    await expect.poll(() => asked).toBe(true);
    for (const section of sections) {
      await openSettings(page, section.open);
      for (const { field, saved } of section.fields) {
        await expectText(field, saved);
        await field.fill("otro");
        await field.fill(saved);
      }
    }
    await notifyDonor.check();
    await notifyDonor.uncheck();
    release();
    await expect(notifyDonor).toBeChecked();
    for (const section of sections) {
      await openSettings(page, section.open);
      for (const { field, now } of section.fields) await expectText(field, now);
    }
  } finally {
    release();
  }
});

const SETTINGS_SAVES = [
  {
    open: /^Correo/,
    path: "/api/settings/email-sender",
    save: "Guardar remitente",
    fields: [
      { label: "Nombre visible del remitente", old: "Remitente viejo", saved: "Remitente nuevo" },
      { label: "Correo para recibir respuestas (Reply-To)", old: "viejo@example.org", saved: "nuevo@example.org" }
    ]
  },
  {
    open: /^Correo/,
    path: "/api/settings/alert-email",
    save: "Guardar correos de alertas",
    fields: [{ label: "Correos para avisos operativos", old: "avisos-viejos@example.org", saved: "avisos-nuevos@example.org" }]
  },
  {
    open: /^Plantillas/,
    path: "/api/settings/email-templates",
    save: "Guardar plantillas de El Salvador",
    fields: [
      { label: "Asunto — Envío de comprobante", old: "Asunto viejo", saved: "Asunto nuevo" },
      { label: "Cuerpo del correo — Envío de comprobante", old: "Cuerpo viejo", saved: "Cuerpo nuevo" }
    ]
  },
  {
    open: /^Wompi/,
    path: "/api/settings/wompi-notifications",
    save: "Guardar notificaciones de Wompi",
    fields: [
      { label: "Correos para notificaciones exitosas de Wompi", old: "wompi-viejo@example.org", saved: "wompi-nuevo@example.org" },
      { label: "Celulares para SMS exitosos de Wompi", old: "70000001", saved: "79999999" },
      { label: "Enviar también el correo de Wompi al donante", old: false, saved: true }
    ]
  }
];

// The settings that the Worker stores and answers, starting from the `old` values above.
function storedSettings() {
  const emailSender = { senderName: "Remitente viejo", senderAddress: "envios@example.org", replyToAddress: "viejo@example.org" };
  const wompiNotifications = {
    emailsNotificacion: "wompi-viejo@example.org", telefonosNotificacion: "70000001", notificarTransaccionCliente: false
  };
  const alerts = { alertEmail: "avisos-viejos@example.org" };
  const templates: Record<string, unknown> = { dteReceipt: { subject: "Asunto viejo", body: "Cuerpo viejo" } };
  const answers: Record<string, () => unknown> = {
    "/api/settings/email-sender": () => ({ emailSender }),
    "/api/settings/wompi-notifications": () => ({ wompiNotifications }),
    "/api/settings/alert-email": () => alerts,
    "/api/settings/email-templates": () => ({
      emailTemplates: {
        definitions: [{
          type: "dteReceipt", scope: "SV_CDE", label: "Envío de comprobante", description: "Correo con el CDE.",
          defaultSubject: "Comprobante", defaultBody: "Cuerpo", placeholders: []
        }],
        placeholders: [],
        templates
      }
    })
  };
  const targets: Record<string, object> = {
    "/api/settings/email-sender": emailSender,
    "/api/settings/wompi-notifications": wompiNotifications,
    "/api/settings/alert-email": alerts
  };
  return {
    has: (path: string) => path in answers,
    answer: (path: string) => structuredClone(answers[path]()),
    save(path: string, body: Record<string, unknown>) {
      Object.assign(targets[path] ?? templates, targets[path] ? body : body.templates);
    }
  };
}

// One of these fields is a checkbox, and the template body is an editable element.
const setting = (page: Page, label: string) => page.getByLabel(label).evaluate((element) => {
  const input = element as HTMLInputElement;
  return input.type === "checkbox" ? input.checked : input.value ?? element.textContent;
});
const changeSetting = (page: Page, label: string, value: string | boolean) =>
  typeof value === "boolean" ? page.getByLabel(label).setChecked(value) : page.getByLabel(label).fill(value);

for (const { path, open, save, fields } of SETTINGS_SAVES) {
  for (const away of [false, true]) {
    test(`keeps what "${save}" stored when a load asked for before it answers later${away ? ", after leaving and coming back" : ""}`, async ({ page }) => {
      let stored = storedSettings();
      let hold = false;
      let held = 0;
      let release = () => {};
      let late = new Promise<void>((resolve) => { release = resolve; });
      await installOwnerAdmin(page, async (route, url) => {
        if (!stored.has(url.pathname)) return false;
        const request = route.request();
        if (request.method() !== "GET") stored.save(url.pathname, request.postDataJSON() as Record<string, unknown>);
        // Read before the save, answered after it.
        const answer = stored.answer(url.pathname);
        if (request.method() === "GET" && hold) {
          held += 1;
          await late;
        }
        await fulfillJson(route, answer);
        return true;
      });
      const changeAndRestore = async () => {
        for (const { label, saved } of fields) {
          await changeSetting(page, label, typeof saved === "boolean" ? !saved : `${saved}9`);
          await changeSetting(page, label, saved);
        }
      };
      const type = async () => { for (const { label, saved } of fields) await changeSetting(page, label, saved); };
      try {
        await openView(page, "Configuración");
        await openSettings(page, open);
        for (const { label, old } of fields) await expect.poll(() => setting(page, label)).toBe(old);
        if (away) {
          await type();
          await openView(page, "Analítica");
          hold = true;
          await openView(page, "Configuración");
          await openSettings(page, open);
        } else {
          hold = true;
          await page.getByTitle("Actualizar", { exact: true }).click();
          await expect.poll(() => held).toBe(4);
          await type();
        }
        await expect.poll(() => held).toBe(4);
        const button = page.getByRole("button", { name: save });
        await button.click();
        await expect(page.locator(".toast")).toBeVisible();
        await expect(button).toBeEnabled();
        await changeAndRestore();
        const answered = page.waitForResponse((response) => new URL(response.url()).pathname === path);
        release();
        await (await answered).finished();
        await settleFrames(page);
        for (const { label, saved } of fields) expect(await setting(page, label)).toBe(saved);

        // Then another owner stores the first values again. The fields hold what was saved here,
        // so a load asked for after the save does fill them.
        stored = storedSettings();
        held = 0;
        late = new Promise<void>((resolve) => { release = resolve; });
        await page.getByTitle("Actualizar", { exact: true }).click();
        await expect.poll(() => held).toBe(4);
        await changeAndRestore();
        release();
        for (const { label, old } of fields) await expect.poll(() => setting(page, label)).toBe(old);
      } finally {
        release();
      }
    });
  }
}

// WCAG contrast of an opaque `rgb()` text colour on a white panel.
function contrastOnWhite(color: string): number {
  const [red, green, blue] = (color.match(/\d+/g) ?? []).map((channel) => {
    const value = Number(channel) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 1.05 / (0.2126 * red + 0.7152 * green + 0.0722 * blue + 0.05);
}

test("says why settings that never loaded cannot be saved, until Actualizar loads them", async ({ page }) => {
  let failing = true;
  let release = () => {};
  let late = Promise.resolve();
  const saves: string[] = [];
  const stored = storedSettings();
  await installOwnerAdmin(page, async (route, url) => {
    if (route.request().method() !== "GET") saves.push(url.pathname);
    // Any one of the requests is enough to lose the whole load.
    if (url.pathname === "/api/credentials") {
      await late;
      if (!failing) return false;
      await fulfillJson(route, { error: "Configuración no disponible" }, 503);
      return true;
    }
    if (!stored.has(url.pathname)) return false;
    await fulfillJson(route, stored.answer(url.pathname));
    return true;
  });
  const failed = "No se pudo cargar lo que está guardado, por eso no puede guardar cambios. Presione Actualizar, junto a «Estado de secretos», para intentarlo de nuevo.";
  const loading = "Cargando lo que está guardado. Podrá guardar cambios cuando termine.";
  const templatesFailed = page.getByText("No se pudieron cargar las plantillas de correo. Presione Actualizar, junto a «Estado de secretos», para intentarlo de nuevo.");
  const templatesLoading = page.getByText("Cargando plantillas de correo.");
  const sections = [
    { open: /^Wompi/, saves: ["Guardar notificaciones de Wompi"] },
    { open: /^Correo/, saves: ["Guardar remitente", "Guardar correos de alertas"] }
  ];
  const expectOff = async (reason: string) => {
    const styles = new Set<string>();
    for (const { open, saves: names } of sections) {
      await openSettings(page, open);
      for (const name of names) {
        await expect(page.getByRole("button", { name })).toBeDisabled();
        await expect(page.getByRole("button", { name })).toHaveAccessibleDescription(reason);
      }
      await expect(page.getByText(reason)).toHaveCount(names.length);
      for (const text of await page.getByText(reason).all()) {
        const { color, size } = await text.evaluate((element) => {
          const { color, fontSize } = getComputedStyle(element);
          return { color, size: fontSize };
        });
        expect(contrastOnWhite(color)).toBeGreaterThanOrEqual(4.5);
        styles.add(`${color} ${size}`);
      }
    }
    expect(styles.size).toBe(1);
  };
  try {
    await openView(page, "Configuración");
    // The live region reads the failure out; the reason stays once that notice is gone.
    await expect(page.getByRole("status")).toContainText("Configuración no disponible");
    await page.locator(".toast").click();
    await expect(page.locator(".toast")).toHaveCount(0);
    await expectOff(failed);
    await openSettings(page, /^Plantillas/);
    await expect(templatesFailed).toBeVisible();
    await expect(templatesLoading).toHaveCount(0);
    expect(saves).toEqual([]);

    failing = false;
    late = new Promise<void>((resolve) => { release = resolve; });
    await page.getByTitle("Actualizar", { exact: true }).click();
    await expect(templatesLoading).toBeVisible();
    await expect(templatesFailed).toHaveCount(0);
    await expectOff(loading);

    release();
    for (const { open, saves: names } of sections) {
      await openSettings(page, open);
      for (const name of names) {
        await expect(page.getByRole("button", { name })).toBeEnabled();
        await expect(page.getByRole("button", { name })).toHaveAccessibleDescription("");
      }
      await expect(page.getByText(loading)).toHaveCount(0);
    }
    await openSettings(page, /^Plantillas/);
    await expect(page.getByLabel("Asunto — Envío de comprobante")).toHaveValue("Asunto viejo");

    // What did load can still be saved when a later load fails.
    failing = true;
    await page.getByTitle("Actualizar", { exact: true }).click();
    await expect(page.locator(".toast")).toContainText("Configuración no disponible");
    await expect(page.getByLabel("Asunto — Envío de comprobante")).toHaveValue("Asunto viejo");
    await openSettings(page, /^Wompi/);
    await expect(page.getByRole("button", { name: "Guardar notificaciones de Wompi" })).toBeEnabled();
    await expect(page.getByText(failed)).toHaveCount(0);
  } finally {
    release();
  }
});

test("keeps the newer settings when an older load answers after it", async ({ page }) => {
  let reads = 0;
  let releaseFirst = () => {};
  const first = new Promise<void>((resolve) => { releaseFirst = resolve; });
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname !== "/api/settings/wompi-notifications") return false;
    reads += 1;
    const older = reads === 1;
    if (older) await first;
    await fulfillJson(route, {
      wompiNotifications: {
        emailsNotificacion: older ? "anterior@example.org" : "vigente@example.org",
        telefonosNotificacion: "",
        notificarTransaccionCliente: false
      }
    });
    return true;
  });
  const emails = page.getByLabel("Correos para notificaciones exitosas de Wompi");
  try {
    await openView(page, "Configuración");
    await expect.poll(() => reads).toBe(1);
    await openView(page, "Analítica");
    await openView(page, "Configuración");
    await openSettings(page, /^Wompi/);
    await expect(emails).toHaveValue("vigente@example.org");
    const olderAnswer = page.waitForResponse("**/api/settings/wompi-notifications");
    releaseFirst();
    await (await olderAnswer).finished();
    await settleFrames(page);
    await expect(emails).toHaveValue("vigente@example.org");
  } finally {
    releaseFirst();
  }
});

test("keeps the sender and template edits that an older settings load answers after", async ({ page }) => {
  let reads = 0;
  let releaseSecond = () => {};
  const second = new Promise<void>((resolve) => { releaseSecond = resolve; });
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname === "/api/settings/email-sender") {
      reads += 1;
      if (reads === 3) {
        await fulfillJson(route, { error: "Configuración no disponible" }, 503);
        return true;
      }
      const revised = reads === 2;
      if (revised) await second;
      await fulfillJson(route, {
        emailSender: {
          senderName: revised ? "Remitente revisado" : "Remitente",
          senderAddress: revised ? "envios-revisados@example.org" : "envios@example.org",
          replyToAddress: revised ? "revisado@example.org" : "soporte@example.org"
        }
      });
      return true;
    }
    if (url.pathname !== "/api/settings/email-templates") return false;
    await fulfillJson(route, {
      emailTemplates: {
        definitions: [{
          type: "dteReceipt",
          scope: "SV_CDE",
          label: "Envío de comprobante",
          description: "Correo que recibe el donante con su CDE en PDF y JSON.",
          defaultSubject: "Comprobante",
          defaultBody: "Cuerpo",
          placeholders: []
        }],
        placeholders: [],
        templates: { dteReceipt: { subject: "Comprobante", body: "Cuerpo" } }
      }
    });
    return true;
  });
  const senderName = page.getByLabel("Nombre visible del remitente");
  const replyTo = page.getByLabel("Correo para recibir respuestas (Reply-To)");
  const subject = page.getByLabel("Asunto — Envío de comprobante");
  const body = page.getByLabel("Cuerpo del correo — Envío de comprobante");
  const refresh = page.getByTitle("Actualizar", { exact: true });
  try {
    await openView(page, "Configuración");
    await openSettings(page, /^Correo/);
    await expect(senderName).toHaveValue("Remitente");
    await refresh.click();
    await expect.poll(() => reads).toBe(2);
    await refresh.click();
    await expect(page.locator(".toast")).toContainText("Configuración no disponible");
    await senderName.fill("Remitente nuevo");
    await replyTo.fill("respuestas-nuevas@example.org");
    await openSettings(page, /^Plantillas/);
    await subject.fill("Asunto nuevo");
    await body.fill("Cuerpo nuevo");
    await openSettings(page, /^Correo/);
    releaseSecond();
    // The address is not a draft: it shows that the older answer has arrived.
    await expect(page.getByText("Dirección activa: envios-revisados@example.org")).toBeVisible();
    await expect(senderName).toHaveValue("Remitente nuevo");
    await expect(replyTo).toHaveValue("respuestas-nuevas@example.org");
    await openSettings(page, /^Plantillas/);
    await expect(subject).toHaveValue("Asunto nuevo");
    await expect(body).toHaveText("Cuerpo nuevo");
  } finally {
    releaseSecond();
  }
});

test("does not report a failed Configuración load once the operator has left the section", async ({ page }) => {
  let asked = false;
  let releaseFailure = () => {};
  const failure = new Promise<void>((resolve) => { releaseFailure = resolve; });
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname !== "/api/settings/alert-email") return false;
    asked = true;
    await failure;
    await fulfillJson(route, { error: "Fallo tardío" }, 503);
    return true;
  });
  try {
    await openView(page, "Configuración");
    await expect.poll(() => asked).toBe(true);
    await openView(page, "Analítica");
    const late = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/settings/alert-email");
    releaseFailure();
    await (await late).finished();
    await settleFrames(page);
    expect(await page.getByText("Fallo tardío").count()).toBe(0);
  } finally {
    releaseFailure();
  }
});

test("does not tell the next account how the previous one's Stripe save ended", async ({ page }) => {
  let saved = false;
  let held = 0;
  let releaseStatus = () => {};
  const status = new Promise<void>((resolve) => { releaseStatus = resolve; });
  await installOwnerAdmin(page, async (route, url) => {
    if (await answerAccountSwitch(route, url)) return true;
    if (url.pathname === "/api/settings/stripe") {
      if (route.request().method() === "POST") {
        saved = true;
        await fulfillJson(route, { updated: ["STRIPE_RESTRICTED_KEY"] });
        return true;
      }
      if (saved && held === 0) {
        held += 1;
        await status;
        await fulfillJson(route, { error: "Estado no disponible" }, 503);
        return true;
      }
    }
    return answerWritableSettings(route, url);
  });
  try {
    await openView(page, "Configuración");
    await openSettings(page, /^Stripe EE\. UU\./);
    await expect(stripeModeText(page)).toHaveText("Pruebas");
    await page.getByLabel("Clave restringida").fill("rk_test_previous_fixture");
    await page.getByRole("button", { name: "Guardar configuración de Stripe" }).click();
    await expect.poll(() => held).toBe(1);
    await switchAccount(page);
    const late = page.waitForResponse((response) => response.url().endsWith("/api/settings/stripe") && response.status() === 503);
    releaseStatus();
    await (await late).finished();
    await settleFrames(page);
    // Read once: a waiting assertion would outlast the notice and pass anyway.
    expect(await page.getByText(/no se pudo actualizar el estado mostrado/).count()).toBe(0);
  } finally {
    releaseStatus();
  }
});

const LOGO_FILE = { name: "logo.png", mimeType: "image/png", buffer: Buffer.from("logo fixture") };

for (const { change, path, act } of [
  {
    change: "the administration logo",
    path: "/api/settings/branding/logo",
    act: (page: Page) => page.locator(".branding-logo-block input[type=file]").first().setInputFiles(LOGO_FILE)
  },
  {
    change: "the donor logo",
    path: "/api/settings/branding/donor-logo",
    act: (page: Page) => page.locator(".branding-logo-block input[type=file]").last().setInputFiles(LOGO_FILE)
  },
  {
    change: "the organization's name",
    path: "/api/settings/branding",
    act: (page: Page) => page.getByRole("button", { name: "Guardar cambios" }).click()
  }
]) {
  test(`shows a refusal of ${change} beside it, and returns to sign-in when the session expired`, async ({ page }) => {
    let status = 500;
    await installOwnerAdmin(page, async (route, url) => {
      if (url.pathname !== path) return false;
      await fulfillJson(route, { error: "Fallo de prueba" }, status);
      return true;
    });
    await openView(page, "Configuración");
    await openSettings(page, /^Marca/);
    await act(page);
    await expect(page.locator(".branding-panel .field-error")).toHaveText("Fallo de prueba");

    status = 401;
    await act(page);
    await expect(page.getByText("Su sesión expiró. Inicie sesión de nuevo.")).toBeVisible();
  });
}

test("saves the sender, and reads it again after new credentials or a new organization name", async ({ page }) => {
  const sent: Array<{ path: string; body: Record<string, unknown> }> = [];
  let sender = { senderName: "Nombre inicial", senderAddress: "envios@example.org", replyToAddress: "" };
  await installOwnerAdmin(page, async (route, url) => {
    const request = route.request();
    if (request.method() !== "GET") {
      const body = request.postDataJSON() as Record<string, unknown>;
      sent.push({ path: url.pathname, body });
      if (url.pathname === "/api/settings/email-sender") {
        sender = { ...sender, senderName: String(body.senderName), replyToAddress: String(body.replyToAddress) };
        await fulfillJson(route, { emailSender: sender });
        return true;
      }
      if (url.pathname === "/api/credentials") {
        sender = { ...sender, senderAddress: String(body.emailFrom) };
        await fulfillJson(route, { updated: ["EMAIL_FROM"], deleted: [] });
        return true;
      }
      if (url.pathname === "/api/settings/branding") {
        sender = { ...sender, senderName: String(body.displayName) };
        await fulfillJson(route, body);
        return true;
      }
    }
    if (url.pathname === "/api/settings/email-sender") {
      await fulfillJson(route, { emailSender: sender });
      return true;
    }
    return answerWritableSettings(route, url);
  });
  const senderName = page.getByLabel("Nombre visible del remitente");
  const legalName = page.getByLabel("Nombre legal");
  await openView(page, "Configuración");
  await openSettings(page, /^Stripe EE\. UU\./);
  await expect(legalName).toHaveValue(STRIPE_ORGANIZATION.legalName);
  await legalName.fill("Nombre legal sin guardar");

  await openSettings(page, /^Correo/);
  await senderName.fill("Tesorería");
  await page.getByLabel("Correo para recibir respuestas (Reply-To)").fill("respuestas@example.org");
  // The answer also carries the active address, which someone else may have changed.
  sender = { ...sender, senderAddress: "ajeno@example.org" };
  await page.getByRole("button", { name: "Guardar remitente" }).click();
  await expect(page.getByRole("status")).toContainText("Configuración del remitente actualizada");
  await expect(page.getByText("Dirección activa: ajeno@example.org")).toBeVisible();
  expect(sent.at(-1)).toEqual({
    path: "/api/settings/email-sender",
    body: { senderName: "Tesorería", replyToAddress: "respuestas@example.org" }
  });

  const emailFrom = page.locator("label", { hasText: "Usado como remitente tanto en Cloudflare Email" }).getByRole("textbox");
  await emailFrom.fill("nuevo@example.org");
  await page.getByRole("button", { name: "Guardar secretos" }).click();
  await expect(page.getByText("Dirección activa: nuevo@example.org")).toBeVisible();
  await expect(emailFrom).toHaveValue("");
  expect(sent.at(-1)).toMatchObject({ path: "/api/credentials", body: { emailFrom: "nuevo@example.org" } });

  await openSettings(page, /^Marca/);
  await page.getByLabel("Nombre de la organización", { exact: true }).fill("Organización renombrada");
  await page.getByRole("button", { name: "Guardar cambios" }).click();
  await openSettings(page, /^Correo/);
  await expect(senderName).toHaveValue("Organización renombrada");

  // Saving the other secrets empties their fields, never the organization being edited.
  await openSettings(page, /^Stripe EE\. UU\./);
  await expect(legalName).toHaveValue("Nombre legal sin guardar");
});

// Both read the sender again once they are stored, because the sender falls back to them.
const SENDER_REREADS = [
  {
    after: "a new organization name",
    typed: ["Correo para recibir respuestas (Reply-To)"],
    async act(page: Page) {
      await openSettings(page, /^Marca/);
      await page.getByLabel("Nombre de la organización", { exact: true }).fill("Organización renombrada");
      await page.getByRole("button", { name: "Guardar cambios" }).click();
    },
    shown: (page: Page) => expect(page.getByLabel("Nombre visible del remitente")).toHaveValue("Organización renombrada")
  },
  {
    after: "new credentials",
    typed: ["Nombre visible del remitente", "Correo para recibir respuestas (Reply-To)"],
    async act(page: Page) {
      await openSettings(page, /^Correo/);
      await page.locator("label", { hasText: "Usado como remitente tanto en Cloudflare Email" }).getByRole("textbox").fill("nuevo@example.org");
      await page.getByRole("button", { name: "Guardar secretos" }).click();
    },
    shown: (page: Page) => expect(page.getByText("Dirección activa: nuevo@example.org")).toBeVisible()
  }
];

// Answers each read of the sender with what was stored when it was asked for. A read made while
// `hold` is set waits for its turn in `held`. While `holdSave` is set, a save of the sender is
// stored at once and answered with `answerSave`.
async function installSender(page: Page, firstLoad: "answered" | "held" = "answered") {
  let sender = { senderName: "Nombre inicial", senderAddress: "envios@example.org", replyToAddress: "viejo@example.org" };
  const state = {
    hold: firstLoad === "held",
    held: [] as Array<(failed?: boolean) => void>,
    holdSave: false,
    answerSave: null as (() => void) | null,
    change(patch: Partial<typeof sender>) { sender = { ...sender, ...patch }; },
    async answer(index: number, failed = false) {
      const answered = page.waitForResponse("**/api/settings/email-sender");
      state.held[index](failed);
      await (await answered).finished();
      await settleFrames(page);
    }
  };
  await installOwnerAdmin(page, async (route, url) => {
    const request = route.request();
    if (request.method() === "GET") {
      if (url.pathname !== "/api/settings/email-sender") return answerWritableSettings(route, url);
      const answer = { emailSender: sender };
      const failed = state.hold && await new Promise<boolean>((resolve) => {
        state.held.push((fail = false) => resolve(fail));
      });
      await (failed ? fulfillJson(route, { error: "Remitente no disponible" }, 503) : fulfillJson(route, answer));
      return true;
    }
    const body = request.postDataJSON() as Record<string, string>;
    if (url.pathname === "/api/settings/email-sender") {
      state.change(body);
      const answer = { emailSender: sender };
      if (state.holdSave) await new Promise<void>((resolve) => { state.answerSave = resolve; });
      await fulfillJson(route, answer);
    } else if (url.pathname === "/api/credentials") {
      state.change({ senderAddress: body.emailFrom });
      await fulfillJson(route, { updated: ["EMAIL_FROM"], deleted: [] });
    } else if (url.pathname === "/api/settings/branding") {
      state.change({ senderName: body.displayName });
      await fulfillJson(route, body);
    } else {
      return false;
    }
    return true;
  });
  await openView(page, "Configuración");
  if (firstLoad === "held") return state;
  await openSettings(page, /^Correo/);
  await expect(page.getByLabel("Nombre visible del remitente")).toHaveValue("Nombre inicial");
  return state;
}

for (const { after, typed, act, shown } of SENDER_REREADS) {
  test(`keeps the sender saved while it was being read again after ${after}`, async ({ page }) => {
    const sender = await installSender(page);
    const replyTo = page.getByLabel("Correo para recibir respuestas (Reply-To)");
    await replyTo.fill("nuevo-reply@example.org");
    sender.hold = true;
    await act(page);
    await expect.poll(() => sender.held.length).toBe(1);
    await openSettings(page, /^Correo/);
    await page.getByRole("button", { name: "Guardar remitente" }).click();
    await expect(page.locator(".toast")).toContainText("Configuración del remitente actualizada");
    await sender.answer(0);
    await expect(replyTo).toHaveValue("nuevo-reply@example.org");
  });

  test(`keeps the sender fields typed while the sender was being read again after ${after}`, async ({ page }) => {
    const sender = await installSender(page);
    sender.hold = true;
    await act(page);
    await expect.poll(() => sender.held.length).toBe(1);
    await openSettings(page, /^Correo/);
    for (const label of typed) await page.getByLabel(label).fill("sin-guardar@example.org");
    await sender.answer(0);
    await shown(page);
    for (const label of typed) await expect(page.getByLabel(label)).toHaveValue("sin-guardar@example.org");
  });
}

test("shows the sender from whichever read was asked for last, the section's or the one after a new name", async ({ page }) => {
  const sender = await installSender(page);
  const refresh = page.getByTitle("Actualizar", { exact: true });
  const senderName = page.getByLabel("Nombre visible del remitente");
  sender.hold = true;
  await refresh.click();
  await expect.poll(() => sender.held.length).toBe(1);
  await SENDER_REREADS[0].act(page);
  await expect.poll(() => sender.held.length).toBe(2);
  await openSettings(page, /^Correo/);
  await sender.answer(1);
  await expect(senderName).toHaveValue("Organización renombrada");
  await sender.answer(0);
  await expect(senderName).toHaveValue("Organización renombrada");

  await SENDER_REREADS[0].act(page);
  await expect.poll(() => sender.held.length).toBe(3);
  sender.change({ senderName: "Nombre ajeno", senderAddress: "ajeno@example.org" });
  await openSettings(page, /^Correo/);
  await refresh.click();
  await expect.poll(() => sender.held.length).toBe(4);
  await sender.answer(3);
  await expect(senderName).toHaveValue("Nombre ajeno");
  await sender.answer(2);
  await expect(senderName).toHaveValue("Nombre ajeno");
  await expect(page.getByText("Dirección activa: ajeno@example.org")).toBeVisible();
});

for (const first of ["the save", "the read"]) {
  test(`shows the saved Reply-To and the new sender address when ${first} answers first`, async ({ page }) => {
    const sender = await installSender(page);
    const replyTo = page.getByLabel("Correo para recibir respuestas (Reply-To)");
    const answerSave = async () => {
      sender.answerSave?.();
      await expect(page.locator(".toast")).toContainText("Configuración del remitente actualizada");
    };
    await replyTo.fill("nuevo-reply@example.org");
    sender.holdSave = true;
    await page.getByRole("button", { name: "Guardar remitente" }).click();
    await expect.poll(() => sender.answerSave !== null).toBe(true);
    sender.hold = true;
    await SENDER_REREADS[1].act(page);
    await expect.poll(() => sender.held.length).toBe(1);
    if (first === "the save") await answerSave();
    await sender.answer(0);
    if (first === "the read") await answerSave();
    await SENDER_REREADS[1].shown(page);
    await expect(replyTo).toHaveValue("nuevo-reply@example.org");
    await expect(page.getByLabel("Nombre visible del remitente")).toHaveValue("Nombre inicial");
  });
}

test("fills Configuración from its first load when the sender was read again before it answered", async ({ page }) => {
  const sender = await installSender(page, "held");
  await expect.poll(() => sender.held.length).toBe(1);
  await SENDER_REREADS[0].act(page);
  await expect.poll(() => sender.held.length).toBe(2);
  await sender.answer(1);
  await openSettings(page, /^Correo/);
  await expect(page.getByRole("button", { name: "Guardar correos de alertas" })).toBeDisabled();
  await sender.answer(0);
  await expect(page.getByRole("button", { name: "Guardar correos de alertas" })).toBeEnabled();
  await SENDER_REREADS[0].shown(page);
  await openSettings(page, /^Wompi/);
  await expect(page.getByRole("button", { name: "Guardar notificaciones de Wompi" })).toBeEnabled();
});

test("reports a failed settings load when the sender was read again meanwhile", async ({ page }) => {
  const sender = await installSender(page);
  sender.hold = true;
  await page.getByTitle("Actualizar", { exact: true }).click();
  await expect.poll(() => sender.held.length).toBe(1);
  await SENDER_REREADS[0].act(page);
  await expect.poll(() => sender.held.length).toBe(2);
  await sender.answer(1);
  await sender.answer(0, true);
  await expect(page.locator(".toast")).toContainText("Remitente no disponible");
});

test("keeps the U.S. organization fields typed before the first Stripe answer", async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  let saved: unknown = null;
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname === "/api/settings/stripe" && route.request().method() === "POST") {
      saved = route.request().postDataJSON();
      await fulfillJson(route, { updated: ["STRIPE_US_LEGAL_NAME"] });
      return true;
    }
    if (url.pathname === "/api/settings/stripe") await held;
    return answerWritableSettings(route, url);
  });
  const legalName = page.getByLabel("Nombre legal");
  const signer = page.getByLabel("Nombre del firmante autorizado");
  try {
    await openView(page, "Configuración");
    await openSettings(page, /^Stripe EE\. UU\./);
    await legalName.fill("Example Church of Texas, Inc.");
    release();
    // What the owner has not touched takes the saved value.
    await expect(signer).toHaveValue(STRIPE_ORGANIZATION.signerName);
    await expect(legalName).toHaveValue("Example Church of Texas, Inc.");
    // Only the edit is sent.
    await page.getByRole("button", { name: "Guardar configuración de Stripe" }).click();
    await expect.poll(() => saved).toMatchObject({ legalName: "Example Church of Texas, Inc." });
    expect(saved).not.toHaveProperty("signerName");
  } finally {
    release();
  }
});

test("drops a Stripe status asked for before a save", async ({ page }) => {
  let reads = 0;
  let releaseOlder = () => {};
  const older = new Promise<void>((resolve) => { releaseOlder = resolve; });
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname !== "/api/settings/stripe") return answerWritableSettings(route, url);
    if (route.request().method() === "POST") {
      await fulfillJson(route, { updated: ["STRIPE_RESTRICTED_KEY"] });
      return true;
    }
    reads += 1;
    const read = reads;
    if (read === 2) await older;
    await fulfillJson(route, stripeSettings(["", "Inicial", "Atrasado", "Vigente"][read]));
    return true;
  });
  try {
    await openView(page, "Configuración");
    await openSettings(page, /^Stripe EE\. UU\./);
    await expect(stripeModeText(page)).toHaveText("Inicial");
    await page.getByTitle("Actualizar", { exact: true }).click();
    await expect.poll(() => reads).toBe(2);
    await page.getByLabel("Clave restringida").fill("rk_test_order_fixture");
    await page.getByRole("button", { name: "Guardar configuración de Stripe" }).click();
    await expect(stripeModeText(page)).toHaveText("Vigente");
    const late = page.waitForResponse((response) => response.url().endsWith("/api/settings/stripe"));
    releaseOlder();
    await (await late).finished();
    await settleFrames(page);
    await expect(stripeModeText(page)).toHaveText("Vigente");
  } finally {
    releaseOlder();
  }
});

test("keeps a saved Stripe field until the new Worker version answers, then trusts the server", async ({ page }) => {
  let reads = 0;
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname === "/api/settings/stripe") {
      if (route.request().method() === "POST") {
        await fulfillJson(route, { updated: ["STRIPE_US_PHONE"] });
        return true;
      }
      reads += 1;
    }
    return answerWritableSettings(route, url);
  });
  const phone = page.getByLabel("Teléfono de la organización");
  await openView(page, "Configuración");
  await openSettings(page, /^Stripe EE\. UU\./);
  await expect(phone).toHaveValue(STRIPE_ORGANIZATION.organizationPhone);
  await phone.fill("+1 555 020 0200");
  await page.getByRole("button", { name: "Guardar configuración de Stripe" }).click();
  await expect.poll(() => reads).toBe(2);
  await settleFrames(page);
  await expect(phone).toHaveValue("+1 555 020 0200");

  await page.clock.setSystemTime(new Date("2026-08-09T16:00:00.000Z"));
  await page.clock.fastForward(121_000);
  await expect.poll(() => reads).toBe(3);
  await expect(phone).toHaveValue(STRIPE_ORGANIZATION.organizationPhone);
});

test("shows the saved U.S. organization when the deployment turns out to issue only in production", async ({ page }) => {
  let settingsOpen = false;
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname !== "/api/settings/emission-environment") return answerWritableSettings(route, url);
    if (!settingsOpen) await fulfillJson(route, { error: "unavailable" }, 503);
    else {
      await fulfillJson(route, {
        emissionEnvironment: { environment: "01", source: "deployment_default", appEnv: "production", locked: true, allowedEnvironments: ["01"] }
      });
    }
    return true;
  });
  settingsOpen = true;
  await openView(page, "Configuración");
  await expect(page.locator(".credential-env").getByRole("button", { name: "Producción 01" })).toHaveClass(/active/);
  await openSettings(page, /^Stripe EE\. UU\./);
  await expect(page.getByLabel("Nombre legal")).toHaveValue(STRIPE_ORGANIZATION.legalName);
  await expect(page.getByLabel("Teléfono de la organización")).toHaveValue(STRIPE_ORGANIZATION.organizationPhone);
});

test("settles an uncertain Stripe receipt without showing whose it is", async ({ page }) => {
  const sent: Array<{ path: string; body: unknown }> = [];
  await installOwnerAdmin(page, async (route, url) => {
    if (!url.pathname.startsWith("/api/settings/stripe/acknowledgments")) return false;
    if (route.request().method() === "POST") {
      sent.push({ path: url.pathname, body: route.request().postDataJSON() });
      await fulfillJson(route, { ok: true });
      return true;
    }
    await fulfillJson(route, {
      acknowledgments: sent.length > 0 ? [] : [{
        id: "ack_fixture",
        revision: 1,
        kind: "ORIGINAL",
        status: "REVIEW",
        failureCode: "delivery_unknown",
        netAmountCents: 5_000,
        donorName: "Donante Ejemplo",
        donorEmail: "donante@example.org"
      }]
    });
    return true;
  });
  await openView(page, "Configuración");
  await openSettings(page, /^Stripe EE\. UU\./);
  await expect(page.getByText("Revisión 1 · Constancia original")).toBeVisible();
  await expect(page.getByText("Requiere conciliación")).toBeVisible();
  await expect(page.getByRole("button", { name: "Confirmar que no se envió" })).toBeVisible();
  await expect(page.getByText(/Donante Ejemplo|donante@example\.org/)).toHaveCount(0);

  await page.getByRole("button", { name: "Confirmar que se envió" }).click();
  await expect(page.getByRole("status")).toContainText("Constancia confirmada como enviada");
  await expect(page.getByText("No hay constancias pendientes de conciliación.")).toBeVisible();
  expect(sent).toEqual([{
    path: "/api/settings/stripe/acknowledgments/ack_fixture/reconcile",
    body: { resolution: "CONFIRMED_SENT" }
  }]);
});

test("saves the alert addresses, the Wompi notices, the writer token and the active environment", async ({ page }) => {
  const sent: Record<string, unknown> = {};
  const target = { appEnv: "staging", scriptName: "staging-worker" };
  const credentialStatus = (writerConfigured: boolean) => ({
    target: { ...target, writerConfigured, writerMissing: writerConfigured ? [] : ["CLOUDFLARE_API_TOKEN"] },
    groups: {},
    certificateExpiresAt: null
  });
  const emission = (environment: string) => ({
    emissionEnvironment: { environment, source: "setting", appEnv: "staging", locked: false, allowedEnvironments: ["00", "01"] }
  });
  await installOwnerAdmin(page, async (route, url) => {
    const request = route.request();
    if (request.method() === "GET") {
      if (url.pathname === "/api/credentials") {
        await fulfillJson(route, { credentials: credentialStatus(false) });
        return true;
      }
      if (url.pathname === "/api/settings/emission-environment") {
        await fulfillJson(route, emission("00"));
        return true;
      }
      return false;
    }
    const body = request.postDataJSON() as Record<string, unknown>;
    sent[url.pathname] = body;
    if (url.pathname === "/api/settings/alert-email") await fulfillJson(route, { alertEmail: body.alertEmail });
    else if (url.pathname === "/api/settings/wompi-notifications") {
      await fulfillJson(route, { wompiNotifications: { ...body, telefonosNotificacion: "+503 7000 0000" } });
    }
    else if (url.pathname === "/api/settings/emission-environment") await fulfillJson(route, emission(String(body.environment)));
    else if (url.pathname === "/api/credentials/writer-token") await fulfillJson(route, { updated: [], credentials: credentialStatus(true) });
    else return false;
    return true;
  });
  const status = page.getByRole("status");
  await openView(page, "Configuración");

  await openSettings(page, /^Correo/);
  await page.getByLabel("Correos para avisos operativos").fill(" avisos@example.org ");
  await page.getByRole("button", { name: "Guardar correos de alertas" }).click();
  await expect(status).toContainText("Correos de alertas actualizados");
  expect(sent["/api/settings/alert-email"]).toEqual({ alertEmail: "avisos@example.org" });
  await expect(page.getByRole("button", { name: "Guardar correos de alertas" })).toBeEnabled();

  await openSettings(page, /^Wompi/);
  await page.getByLabel("Celulares para SMS exitosos de Wompi").fill("70000000");
  await page.getByRole("button", { name: "Guardar notificaciones de Wompi" }).click();
  await expect(status).toContainText("Notificaciones de Wompi actualizadas");
  expect(sent["/api/settings/wompi-notifications"]).toEqual({
    emailsNotificacion: "",
    telefonosNotificacion: "70000000",
    notificarTransaccionCliente: false
  });
  await expect(page.getByLabel("Celulares para SMS exitosos de Wompi")).toHaveValue("+503 7000 0000");

  await page.getByLabel("Token API de Cloudflare").fill("writer_token_fixture");
  await page.getByRole("button", { name: "Activar edición" }).click();
  await expect(page.getByText("Guardado seguro de credenciales habilitado")).toBeVisible();
  expect(sent["/api/credentials/writer-token"]).toEqual({ token: "writer_token_fixture" });

  await openSettings(page, /^Ambiente/);
  await page.locator(".credential-runtime-selector").getByRole("button", { name: "Producción 01" }).click();
  await page.getByRole("dialog").getByRole("button", { name: /^Confirmar/ }).click();
  await expect(status).toContainText("Ambiente de emisión cambiado a");
  await expect(page.getByTitle("Ambiente de emisión activo")).toContainText("Producción");
  expect(sent["/api/settings/emission-environment"]).toEqual({ environment: "01" });
});

test("preloads and edits owner-visible U.S. organization settings while Stripe credentials stay write-only", async ({ page }) => {
  const configuration = {
    legalName: "Friends of Example Church, Inc.",
    ein: "12-3456789",
    timeZone: "America/New_York",
    organizationPhone: "+1 (616) 555-0143",
    organizationWebsite: "https://example.org",
    organizationMailingAddress: "100 Example Avenue\nExample City, NY 10001\nUnited States",
    signerName: "Alex Example",
    signerTitle: "Treasurer"
  };
  let submitted: Record<string, unknown> | null = null;
  await installOwnerAdmin(page, async (route, url) => {
    const request = route.request();
    if (url.pathname === "/api/settings/emission-environment" && request.method() === "GET") {
      await fulfillJson(route, {
        emissionEnvironment: {
          environment: "01",
          source: "deployment_default",
          appEnv: "production",
          locked: true,
          allowedEnvironments: ["01"]
        }
      });
      return true;
    }
    if (url.pathname === "/api/credentials" && request.method() === "GET") {
      await fulfillJson(route, {
        credentials: {
          target: { appEnv: "staging", scriptName: "staging-worker", writerConfigured: true, writerMissing: [] },
          groups: {},
          certificateExpiresAt: null,
          stripeOperational: { appEnv: "staging", mode: "Pruebas", mockMode: false, localProxyConfigured: false }
        }
      });
      return true;
    }
    if (url.pathname === "/api/settings/stripe" && request.method() === "GET") {
      // Después del POST este GET sigue sirviendo la `configuration` previa: es el
      // isolate que aún tiene el env anterior a la nueva versión del Worker.
      await fulfillJson(route, {
        stripe: {
          credentials: { label: "Stripe EE. UU.", ready: true, items: [] },
          operational: { appEnv: "staging", mode: "Pruebas", mockMode: false, localProxyConfigured: false },
          configuration,
          webhookHealth: { state: "none", label: "Sin eventos recibidos" }
        }
      });
      return true;
    }
    if (url.pathname === "/api/settings/stripe" && request.method() === "POST") {
      submitted = request.postDataJSON() as Record<string, unknown>;
      await fulfillJson(route, { updated: ["STRIPE_US_PHONE", "STRIPE_US_TIME_ZONE"] });
      return true;
    }
    return false;
  });

  await openView(page, "Configuración");
  await page.getByRole("button", { name: /^Stripe EE\. UU\./ }).click();

  await expect(page.getByLabel("Nombre legal")).toHaveValue(configuration.legalName);
  await expect(page.getByLabel("EIN")).toHaveValue(configuration.ein);
  await expect(page.getByLabel("Zona horaria")).toHaveValue(configuration.timeZone);
  await expect(page.getByLabel("Zona horaria")).toHaveJSProperty("tagName", "SELECT");
  await expect(page.getByLabel("Teléfono de la organización")).toHaveValue(configuration.organizationPhone);
  await expect(page.getByLabel("Sitio web")).toHaveValue(configuration.organizationWebsite);
  await expect(page.getByLabel("Dirección postal")).toHaveValue(configuration.organizationMailingAddress);
  await expect(page.getByLabel("Nombre del firmante autorizado")).toHaveValue(configuration.signerName);
  await expect(page.getByLabel("Cargo del firmante autorizado")).toHaveValue(configuration.signerTitle);
  await expect(page.getByLabel("Clave restringida")).toHaveValue("");
  await expect(page.getByLabel("Clave restringida")).toHaveAttribute("type", "password");

  await page.getByLabel("Zona horaria").selectOption("America/Chicago");
  await page.getByLabel("Teléfono de la organización").fill("+1 (312) 555-0100");
  const staleRefresh = page.waitForResponse((response) =>
    new URL(response.url()).pathname === "/api/settings/stripe" && response.request().method() === "GET");
  await page.getByRole("button", { name: "Guardar configuración de Stripe" }).click();

  await expect.poll(() => submitted).toEqual({
    restrictedKey: "",
    publishableKey: "",
    paymentMethodConfigurationId: "",
    billingPortalConfigurationId: "",
    timeZone: "America/Chicago",
    organizationPhone: "+1 (312) 555-0100"
  });
  for (const untouchedField of [
    "legalName",
    "ein",
    "organizationWebsite",
    "organizationMailingAddress",
    "signerName",
    "signerTitle"
  ]) {
    expect(submitted!).not.toHaveProperty(untouchedField);
  }

  // El GET de refresco ya respondió con la `configuration` original. El formulario debe
  // conservar los valores aceptados; si se rehidratara de esa lectura, el teléfono
  // volvería al anterior y el siguiente guardado lo reescribiría encima del nuevo.
  await staleRefresh;
  await expect(page.getByLabel("Teléfono de la organización")).toHaveValue("+1 (312) 555-0100");
  await expect(page.getByLabel("Zona horaria")).toHaveValue("America/Chicago");
});

test("clears Stripe write-only replacements after POST success even when status refresh fails", async ({ page }) => {
  let postSucceeded = false;
  let submitted: Record<string, unknown> | null = null;
  const legalName = "Friends of Durable Example, Inc.";
  await installOwnerAdmin(page, async (route, url) => {
    const request = route.request();
    if (url.pathname === "/api/credentials" && request.method() === "GET") {
      if (postSucceeded) {
        await fulfillJson(route, { error: "refresh_failed" }, 503);
      } else {
        await fulfillJson(route, {
          credentials: {
            target: { appEnv: "staging", scriptName: "staging-worker", writerConfigured: true, writerMissing: [] },
            groups: {},
            certificateExpiresAt: null,
            stripeOperational: { appEnv: "staging", mode: "Pruebas", mockMode: false, localProxyConfigured: false }
          }
        });
      }
      return true;
    }
    if (url.pathname === "/api/settings/stripe" && request.method() === "POST") {
      submitted = request.postDataJSON() as Record<string, unknown>;
      postSucceeded = true;
      await fulfillJson(route, { updated: ["STRIPE_RESTRICTED_KEY"] });
      return true;
    }
    if (url.pathname === "/api/settings/stripe" && request.method() === "GET") {
      if (postSucceeded) {
        await fulfillJson(route, { error: "refresh_failed" }, 503);
      } else {
        await fulfillJson(route, {
          stripe: {
            credentials: { label: "Stripe EE. UU.", ready: true, items: [] },
            operational: { appEnv: "staging", mode: "Pruebas", mockMode: false, localProxyConfigured: false },
            configuration: {
              legalName,
              ein: "12-3456789",
              timeZone: "America/New_York",
              organizationPhone: "+1 555 010 0100",
              organizationWebsite: "https://example.org",
              organizationMailingAddress: "100 Test Avenue\nNew York, NY 10001, USA",
              signerName: "Test Signer",
              signerTitle: "Treasurer"
            },
            webhookHealth: { state: "none", label: "Sin eventos recibidos" }
          }
        });
      }
      return true;
    }
    return false;
  });
  await openView(page, "Configuración");
  await page.getByRole("button", { name: /^Stripe EE\. UU\./ }).click();
  const replacement = page.getByLabel("Clave restringida");
  const visibleLegalName = page.getByLabel("Nombre legal");
  await expect(visibleLegalName).toHaveValue(legalName);
  await replacement.fill("rk_test_write_only_fixture");

  await page.getByRole("button", { name: "Guardar configuración de Stripe" }).click();

  await expect.poll(() => postSucceeded).toBe(true);
  expect(submitted).toEqual({
    restrictedKey: "rk_test_write_only_fixture",
    publishableKey: "",
    paymentMethodConfigurationId: "",
    billingPortalConfigurationId: ""
  });
  for (const organizationField of [
    "legalName",
    "ein",
    "timeZone",
    "organizationPhone",
    "organizationWebsite",
    "organizationMailingAddress",
    "signerName",
    "signerTitle"
  ]) {
    expect(submitted!).not.toHaveProperty(organizationField);
  }
  await expect(replacement).toHaveValue("");
  await expect(visibleLegalName).toHaveValue(legalName);
  await expect(page.getByRole("status")).toContainText(
    "Configuración de Stripe guardada, pero no se pudo actualizar el estado mostrado."
  );
  await expectStays(page);
});

test("keeps Stripe controls busy while an unrelated settings action finishes", async ({ page }) => {
  let stripePostStarted = false;
  let releaseStripePost!: () => void;
  const stripePostBarrier = new Promise<void>((resolve) => { releaseStripePost = resolve; });
  const configuration = {
    legalName: "Friends of Busy Example, Inc.",
    ein: "12-3456789",
    timeZone: "America/New_York",
    organizationPhone: "+1 555 010 0100",
    organizationWebsite: "https://example.org",
    organizationMailingAddress: "100 Test Avenue\nNew York, NY 10001, USA",
    signerName: "Test Signer",
    signerTitle: "Treasurer"
  };
  await installOwnerAdmin(page, async (route, url) => {
    const request = route.request();
    if (url.pathname === "/api/credentials" && request.method() === "GET") {
      await fulfillJson(route, {
        credentials: {
          target: { appEnv: "staging", scriptName: "staging-worker", writerConfigured: true, writerMissing: [] },
          groups: {},
          certificateExpiresAt: null,
          stripeOperational: { appEnv: "staging", mode: "Pruebas", mockMode: false, localProxyConfigured: false }
        }
      });
      return true;
    }
    if (url.pathname === "/api/settings/stripe" && request.method() === "GET") {
      await fulfillJson(route, {
        stripe: {
          credentials: { label: "Stripe EE. UU.", ready: true, items: [] },
          operational: { appEnv: "staging", mode: "Pruebas", mockMode: false, localProxyConfigured: false },
          configuration,
          webhookHealth: { state: "none", label: "Sin eventos recibidos" }
        }
      });
      return true;
    }
    if (url.pathname === "/api/settings/stripe" && request.method() === "POST") {
      stripePostStarted = true;
      await stripePostBarrier;
      await fulfillJson(route, { updated: ["STRIPE_RESTRICTED_KEY"] });
      return true;
    }
    if (url.pathname === "/api/settings/email-sender" && request.method() === "PUT") {
      await fulfillJson(route, {
        emailSender: {
          senderName: "MISION EXAMPLEORGANIZATION",
          senderAddress: "envios@example.org",
          replyToAddress: "soporte@example.org"
        }
      });
      return true;
    }
    return false;
  });

  try {
    await openView(page, "Configuración");
    await page.getByRole("button", { name: /^Stripe EE\. UU\./ }).click();
    await expect(page.getByLabel("Nombre legal")).toHaveValue(configuration.legalName);
    await page.getByLabel("Clave restringida").fill("rk_test_busy_fixture");
    const stripeSave = page.getByRole("button", { name: "Guardar configuración de Stripe" });
    await stripeSave.click();
    await expect.poll(() => stripePostStarted).toBe(true);

    await page.getByRole("button", { name: /^Correo/ }).click();
    await page.getByRole("button", { name: "Guardar remitente" }).click();
    await expect(page.getByRole("status")).toContainText("Configuración del remitente actualizada");

    await page.getByRole("button", { name: /^Stripe EE\. UU\./ }).click();
    await expect(page.getByRole("button", { name: /Guardar configuración de Stripe|Guardando/ })).toBeDisabled();
  } finally {
    releaseStripePost();
  }
});

test("clears the staged webhook secret after POST success even when status refresh fails", async ({ page }) => {
  let stageSucceeded = false;
  await installOwnerAdmin(page, async (route, url) => {
    const request = route.request();
    if (url.pathname === "/api/credentials" && request.method() === "GET") {
      if (stageSucceeded) {
        await fulfillJson(route, { error: "refresh_failed" }, 503);
      } else {
        await fulfillJson(route, {
          credentials: {
            target: { appEnv: "staging", scriptName: "staging-worker", writerConfigured: true, writerMissing: [] },
            groups: {},
            certificateExpiresAt: null,
            stripeOperational: { appEnv: "staging", mode: "Pruebas", mockMode: false, localProxyConfigured: false }
          }
        });
      }
      return true;
    }
    if (url.pathname === "/api/settings/stripe/webhook-secret/stage" && request.method() === "POST") {
      stageSucceeded = true;
      await fulfillJson(route, { ok: true });
      return true;
    }
    if (stageSucceeded && url.pathname === "/api/settings/stripe" && request.method() === "GET") {
      await fulfillJson(route, { error: "refresh_failed" }, 503);
      return true;
    }
    return false;
  });
  await openView(page, "Configuración");
  await page.getByRole("button", { name: /^Stripe EE\. UU\./ }).click();
  const nextSecret = page.locator('input[name="stripe-webhook-secret-next"]');
  await nextSecret.fill("whsec_next_write_only_fixture");

  await page.getByRole("button", { name: "Preparar secreto siguiente" }).click();

  await expect.poll(() => stageSucceeded).toBe(true);
  await expect(nextSecret).toHaveValue("");
  await expect(page.getByRole("status")).toContainText(
    "Secreto siguiente preparado, pero no se pudo actualizar el estado mostrado."
  );
});

for (const { verb, button, notice } of [
  { verb: "promote", button: "Promover secreto preparado", notice: "Secreto promovido, pero el estado mostrado requiere conciliación." },
  { verb: "cancel", button: "Cancelar secreto preparado", notice: "Secreto cancelado, pero el estado mostrado requiere conciliación." }
]) {
  test(`commits a webhook secret ${verb} before refresh and locks rotation until status reconciliation`, async ({ page }) => {
    let rotated = false;
    const stripeGroup = {
      label: "Stripe EE. UU.",
      ready: true,
      items: [{ name: "STRIPE_WEBHOOK_SECRET_NEXT", label: "Secreto siguiente", configured: true, protected: true }]
    };
    await installOwnerAdmin(page, async (route, url) => {
      const request = route.request();
      if (url.pathname === "/api/credentials" && request.method() === "GET") {
        if (rotated) {
          await fulfillJson(route, { error: "refresh_failed" }, 503);
        } else {
          await fulfillJson(route, {
            credentials: {
              target: { appEnv: "staging", scriptName: "staging-worker", writerConfigured: true, writerMissing: [] },
              groups: { stripe: stripeGroup },
              certificateExpiresAt: null,
              stripeOperational: { appEnv: "staging", mode: "Pruebas", mockMode: false, localProxyConfigured: false }
            }
          });
        }
        return true;
      }
      if (url.pathname === "/api/settings/stripe" && request.method() === "GET") {
        if (rotated) {
          await fulfillJson(route, { error: "refresh_failed" }, 503);
        } else {
          await fulfillJson(route, {
            stripe: {
              credentials: stripeGroup,
              operational: { appEnv: "staging", mode: "Pruebas", mockMode: false, localProxyConfigured: false },
              webhookHealth: { state: "none", label: "Sin eventos recibidos" }
            }
          });
        }
        return true;
      }
      if (url.pathname === `/api/settings/stripe/webhook-secret/${verb}` && request.method() === "POST") {
        rotated = true;
        await fulfillJson(route, { ok: true, updated: ["STRIPE_WEBHOOK_SECRET", "STRIPE_WEBHOOK_SECRET_NEXT"], audit: "ok" });
        return true;
      }
      return false;
    });

    await openView(page, "Configuración");
    await page.getByRole("button", { name: /^Stripe EE\. UU\./ }).click();
    const promote = page.getByRole("button", { name: "Promover secreto preparado" });
    const cancel = page.getByRole("button", { name: "Cancelar secreto preparado" });
    await page.getByRole("button", { name: button }).click();

    await expect.poll(() => rotated).toBe(true);
    await expect(page.getByRole("status")).toContainText(
      notice
    );
    await expect(promote).toBeDisabled();
    await expect(cancel).toBeDisabled();
    await expect(page.getByText("Rotación guardada; actualice el estado antes de otra acción.")).toBeVisible();
  });
}

// ----- Findings from the production walk of 2026-12-03 -----

test("says in Analítica when a figure is withheld or a list is cut short", async ({ page }) => {
  const lapsedDonor = (index: number) => ({
    donorName: `Donante Ejemplo ${index}`,
    donorEmail: `donante${index}@example.org`,
    totalCents: 10_000 - index,
    lastGiftAt: "2026-06-01T15:00:00.000Z"
  });
  const withheld = {
    ...analyticsWithData(),
    lapsed: { count: 28, donors: [lapsedDonor(1), lapsedDonor(2)] },
    projection: { currentMonthKey: "2026-08", currentMonthCents: 1_000_000, movingAverageCents: 672_000, runRateCents: null }
  };
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname !== "/api/analytics") return false;
    await fulfillJson(route, { analytics: withheld });
    return true;
  });
  await openView(page, "Analítica");
  await page.getByRole("tab", { name: "Análisis profundo" }).click();

  const lapsed = page.locator(".analytics-card", { has: page.getByRole("heading", { name: "Donantes inactivos" }) });
  await expect(lapsed).toContainText("Inactivos28");
  await expect(lapsed).toContainText("Se muestran los 2 con mayor total histórico.");

  const projection = page.locator(".analytics-card", { has: page.getByRole("heading", { name: "Proyección" }) });
  await expect(projection.locator(".analytics-projection")).toHaveText("Proyección simple del mes—");
  await expect(projection).toContainText("Disponible desde el día 7 del mes");
  await expect(projection).not.toContainText("no es un pronóstico");
});

test("keeps the navigation in view while a long page scrolls", async ({ page }) => {
  const entry = (index: number) => ({
    id: `audit_${index}`,
    actor_type: "SYSTEM",
    actor_id: null,
    action: "DTE_ACCEPTED_FINALIZED",
    entity_type: "stripe_acknowledgment",
    entity_id: `entity_${index}`,
    summary: "Fila de relleno",
    metadata_json: "{}",
    created_at: "2026-08-01T15:00:00.000Z",
    actor_name: null,
    actor_email: null,
    actor_ip: null,
    actor_context: null
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname !== "/api/audit") return false;
    await fulfillJson(route, { audit: Array.from({ length: 80 }, (_, index) => entry(index)), nextCursor: null });
    return true;
  });
  await openView(page, "Auditoría");
  await expect(page.getByRole("table").locator("tbody tr")).toHaveCount(80);

  // The two codes production showed in English.
  await expect(page.getByRole("table").locator("tbody tr").first()).toContainText("Cierre posterior a la aceptación completado");
  await expect(page.getByRole("table").locator("tbody tr").first()).toContainText("Constancia de EE. UU.");

  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(900);
  const sidebar = await page.locator("aside.sidebar").boundingBox();
  expect(Math.abs(sidebar!.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(sidebar!.height - 900)).toBeLessThanOrEqual(1);
  await expect(page.getByRole("button", { name: "Documentos", exact: true })).toBeInViewport();
  await expect(page.getByRole("button", { name: "Configuración", exact: true })).toBeInViewport();
});

test("keeps the Analítica cards about today when the chosen period has no donations", async ({ page }) => {
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname !== "/api/analytics") return false;
    await fulfillJson(route, {
      analytics: {
        ...analyticsWithData(),
        hasData: false,
        lapsed: {
          count: 1,
          donors: [{ donorName: "Donante Ejemplo", donorEmail: "donante@example.org", totalCents: 10_000, lastGiftAt: "2026-06-01T15:00:00.000Z" }]
        }
      }
    });
    return true;
  });
  await openView(page, "Analítica");
  await expect(page.getByText("Sin donaciones en este período.")).toBeVisible();

  // Donantes inactivos and Proyección describe today, whatever the period.
  const lapsed = page.locator(".analytics-card", { has: page.getByRole("heading", { name: "Donantes inactivos" }) });
  await expect(lapsed).toContainText("Inactivos1");
  const projection = page.locator(".analytics-card", { has: page.getByRole("heading", { name: "Proyección" }) });
  await expect(projection).toContainText("Promedio móvil (3 meses)$6,720.00");

  // The sections about the period itself stay away.
  await expect(page.getByRole("tablist", { name: "Secciones de analítica" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Retención por cohortes" })).toHaveCount(0);
});

test("opens the next section from its top after a long one was scrolled", async ({ page }) => {
  const entry = (index: number) => ({
    id: `audit_${index}`,
    actor_type: "SYSTEM",
    actor_id: null,
    action: "LOGIN",
    entity_type: "user",
    entity_id: `entity_${index}`,
    summary: "Fila de relleno",
    metadata_json: "{}",
    created_at: "2026-08-01T15:00:00.000Z",
    actor_name: null,
    actor_email: null,
    actor_ip: null,
    actor_context: null
  });
  // Short enough that Configuración scrolls too: the offset would otherwise survive the change.
  await page.setViewportSize({ width: 1440, height: 500 });
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname !== "/api/audit") return false;
    await fulfillJson(route, { audit: Array.from({ length: 80 }, (_, index) => entry(index)), nextCursor: null });
    return true;
  });
  await openView(page, "Auditoría");
  await expect(page.getByRole("table").locator("tbody tr")).toHaveCount(80);
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(900);

  await openView(page, "Configuración");
  expect(await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)).toBeGreaterThan(100);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});

test("shows Exportar as loading until its first answer arrives", async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname !== "/api/admin/backups") return false;
    await held;
    await fulfillJson(route, { months: [] });
    return true;
  });
  await openView(page, "Exportar");

  const finalEmptyStates = [
    "Sin datos para este rango.",
    "Sin donaciones aceptadas para este año.",
    "Sin donaciones de Stripe para este año.",
    "Aún no hay meses cerrados para respaldar."
  ];
  await expect(page.getByText("Cargando…")).toHaveCount(5);
  for (const text of finalEmptyStates) await expect(page.getByText(text)).toHaveCount(0);

  release();
  for (const text of finalEmptyStates) await expect(page.getByText(text)).toBeVisible();
  await expect(page.getByText("Cargando…")).toHaveCount(0);
  await expect(page.getByText("Buscar donante", { exact: true })).toHaveCount(2);
});

test("says Exportar could not load instead of loading forever", async ({ page }) => {
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname !== "/api/admin/backups") return false;
    await fulfillJson(route, { error: "backups_unavailable" }, 503);
    return true;
  });
  await openView(page, "Exportar");

  await expect(page.getByText("No se pudo cargar. Recargue la página para intentar de nuevo.")).toHaveCount(5);
  await expect(page.getByText("Cargando…")).toHaveCount(0);
});

function explorerDonor(index: number) {
  return {
    key: `donor_${index}`,
    documentType: "13",
    documentNumber: `0123456${index}-9`,
    name: `Donante Ejemplo Con Nombre Largo ${index}`,
    email: `donante.con.un.correo.largo.${index}@example.org`,
    phone: "7000-0000",
    department: "06",
    municipality: "22",
    district: "01",
    address: "Colonia Ejemplo, Calle Principal 123",
    country: null,
    firstGiftAt: "2026-01-04T15:00:00.000Z",
    lastGiftAt: "2026-08-02T15:00:00.000Z",
    giftCount: 12,
    totalCents: 1_234_500,
    preferredGiftType: "DIEZMO",
    source: "MIXED"
  };
}

test("keeps the donors on screen when another page of Donantes fails, and asks for that page again", async ({ page }) => {
  let failure = 0;
  const offsets: string[] = [];
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname !== "/api/donors") return false;
    const offset = Number(url.searchParams.get("offset"));
    offsets.push(String(offset));
    if (failure) {
      await fulfillJson(route, { error: "Donantes no disponible" }, failure);
    } else {
      const donors = offset === 0 ? Array.from({ length: 25 }, (_, index) => explorerDonor(index)) : [explorerDonor(90)];
      await fulfillJson(route, { donors, total: 26, limit: 25, offset, hasMore: offset === 0 });
    }
    return true;
  });
  await openView(page, "Donantes");
  const rows = page.getByRole("table", { name: "Donantes" }).locator("tbody tr");
  const previous = page.getByRole("button", { name: "Anterior" });
  const next = page.getByRole("button", { name: "Siguiente" });
  await expect(rows).toHaveCount(25);

  failure = 503;
  await next.click();
  await expect(page.getByRole("alert")).toContainText("No se pudieron cargar los donantes. Intente de nuevo.");
  await expect(rows).toHaveCount(25);
  await expect(page.getByText("Mostrando 1 a 25 de 26 donantes")).toBeVisible();
  await expect(previous).toBeDisabled();

  failure = 0;
  await next.click();
  await expect(page.getByText("Mostrando 26 a 26 de 26 donantes")).toBeVisible();
  expect(offsets.slice(-3)).toEqual(["0", "25", "25"]);

  // Donors found with other filters do not stay under the new ones.
  failure = 503;
  await page.getByLabel("Nombre", { exact: true }).fill("Otro");
  await page.getByRole("button", { name: "Actualizar" }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(rows).toHaveCount(0);
});

test("does not leave donors of one environment under the other", async ({ page }) => {
  let releaseEnvironment = () => {};
  const changed = new Promise<void>((resolve) => { releaseEnvironment = resolve; });
  let environmentReads = 0;
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname === "/api/settings/emission-environment") {
      // Another owner changed it since this one signed in.
      environmentReads += 1;
      const environment = environmentReads === 1 ? "00" : "01";
      if (environment === "01") await changed;
      await fulfillJson(route, {
        emissionEnvironment: { environment, source: "setting", appEnv: "local", locked: false, allowedEnvironments: ["00", "01"] }
      });
      return true;
    }
    if (url.pathname !== "/api/donors") return false;
    if (url.searchParams.get("environment") === "01") await fulfillJson(route, { error: "Donantes no disponible" }, 503);
    else await fulfillJson(route, { donors: [explorerDonor(1)], total: 1, limit: 25, offset: 0, hasMore: false });
    return true;
  });
  try {
    await openView(page, "Donantes");
    const rows = page.getByRole("table", { name: "Donantes" }).locator("tbody tr");
    await expect(rows).toHaveCount(1);
    releaseEnvironment();
    await expect(page.getByRole("alert")).toContainText("No se pudieron cargar los donantes");
    await expect(rows).toHaveCount(0);
  } finally {
    releaseEnvironment();
  }
});

test("fits the Donantes table beside the open detail panel", async ({ page }) => {
  await page.setViewportSize({ width: 1525, height: 959 });
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname !== "/api/donors") return false;
    await fulfillJson(route, { donors: [explorerDonor(1), explorerDonor(2), explorerDonor(3)], total: 3, limit: 25, offset: 0, hasMore: false });
    return true;
  });
  await openView(page, "Donantes");
  await expect(page.getByRole("table", { name: "Donantes" }).locator("tbody tr")).toHaveCount(3);
  await expect(page.getByRole("button", { name: "Cerrar detalle" })).toBeVisible();

  const overflow = await page.locator(".donor-table-scroll").evaluate((element) => element.scrollWidth - element.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
  await expect(page.getByRole("table", { name: "Donantes" }).getByText("02/08/2026", { exact: false }).first()).toBeInViewport({ ratio: 1 });
});

test("labels the Documentos status filter and lines up the Contingencia cards", async ({ page }) => {
  await page.setViewportSize({ width: 1525, height: 959 });
  await installOwnerAdmin(page);

  const label = page.locator(".document-toolbar .toolbar-label");
  await expect(label).toHaveText("Estado");
  const [labelBox, filterBox] = await Promise.all([
    label.boundingBox(),
    page.getByRole("combobox", { name: "Estado del documento" }).boundingBox()
  ]);
  expect(labelBox!.x + labelBox!.width).toBeLessThanOrEqual(filterBox!.x);
  expect(Math.abs(labelBox!.y + labelBox!.height / 2 - (filterBox!.y + filterBox!.height / 2))).toBeLessThanOrEqual(2);

  await openView(page, "Donaciones");
  const search = page.getByPlaceholder("Nombre, correo o control");
  expect(await search.evaluate((element: HTMLInputElement) => {
    const context = document.createElement("canvas").getContext("2d")!;
    const style = getComputedStyle(element);
    context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    const room = element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    return context.measureText(element.placeholder).width <= room;
  })).toBe(true);

  // At this width "Correo transitorio inmediato" wraps and its neighbours do not.
  await page.setViewportSize({ width: 1180, height: 900 });
  await openView(page, "Contingencia");
  const cards = page.getByLabel("Flujo de reintento automático").locator("article");
  await expect(cards).toHaveCount(4);
  const tops = await cards.evaluateAll((elements) => elements.map((element) => {
    const card = element.getBoundingClientRect().top;
    return {
      eyebrow: Math.round(element.querySelector("span")!.getBoundingClientRect().top - card),
      title: Math.round(element.querySelector("strong")!.getBoundingClientRect().top - card),
      titleHeight: Math.round(element.querySelector("strong")!.getBoundingClientRect().height)
    };
  }));
  // The fixture only proves something if one title is taller than another.
  expect(new Set(tops.map((card) => card.titleHeight)).size).toBeGreaterThan(1);
  expect(new Set(tops.map((card) => card.eyebrow)).size).toBe(1);
  expect(new Set(tops.map((card) => card.title)).size).toBe(1);
});

test("styles the Configuración fields, upload buttons and section list consistently", async ({ page }) => {
  await page.setViewportSize({ width: 1525, height: 959 });
  await installOwnerAdmin(page, async (route, url) => {
    if (url.pathname === "/api/branding") {
      await fulfillJson(route, {
        displayName: "MISION EXAMPLEORGANIZATION",
        accentColor: "#0f766e",
        supportEmail: "soporte@example.org",
        logoVersion: null,
        donorLogoVersion: null
      });
      return true;
    }
    if (url.pathname === "/api/settings/email-templates") {
      await fulfillJson(route, {
        emailTemplates: {
          definitions: [{
            type: "dteReceipt",
            scope: "SV_CDE",
            label: "Envío de comprobante",
            description: "Correo que recibe el donante con su CDE en PDF y JSON.",
            defaultSubject: "Comprobante de su donación {{numeroControl}}",
            defaultBody: "Cuerpo salvadoreño",
            placeholders: ["{{numeroControl}}"]
          }],
          placeholders: [],
          templates: { dteReceipt: { subject: "Comprobante de su donación", body: "Cuerpo salvadoreño" } }
        }
      });
      return true;
    }
    if (url.pathname === "/api/settings/stripe" && route.request().method() === "GET") {
      await fulfillJson(route, {
        stripe: {
          credentials: { label: "Stripe EE. UU.", ready: false, items: [] },
          operational: { appEnv: "production", mode: "Producción", mockMode: false, localProxyConfigured: false },
          webhookHealth: {
            state: "observed",
            lastReceivedAt: "2026-08-09T15:30:00.000Z",
            eventType: "checkout.session.completed",
            processingStatus: "PROCESSED",
            livemodeMatches: true,
            verifiedByProcessedEvent: true
          }
        }
      });
      return true;
    }
    return false;
  });
  await openView(page, "Configuración");

  // Estado de secretos names the Worker and its deployment in Spanish.
  await expect(page.locator(".credential-status-panel .panel-head p")).toHaveText("Worker staging-worker · Staging");

  // Section list: every description is readable in full.
  const descriptions = page.getByRole("navigation", { name: "Secciones de credenciales" }).locator(".credential-settings-nav-item small");
  await expect(descriptions).toHaveCount(8);
  expect(await descriptions.evaluateAll((elements) => elements.filter((element) => element.scrollWidth > element.clientWidth).length)).toBe(0);

  // Plantillas: subject and body look like every other field.
  await page.getByRole("button", { name: /^Plantillas/ }).click();
  const subject = page.getByLabel("Asunto — Envío de comprobante");
  const body = page.getByLabel("Cuerpo del correo — Envío de comprobante");
  const fieldStyle = (element: HTMLElement) => {
    const style = getComputedStyle(element);
    return { border: style.borderTopWidth, radius: style.borderTopLeftRadius, height: element.getBoundingClientRect().height };
  };
  expect(await subject.evaluate(fieldStyle)).toEqual({ border: "1px", radius: "10px", height: 40 });
  expect(await body.evaluate(fieldStyle)).toMatchObject({ border: "1px", radius: "10px" });
  const [subjectBox, cardBox] = await Promise.all([subject.boundingBox(), page.locator(".email-template-card").first().boundingBox()]);
  expect(Math.abs(subjectBox!.width - cardBox!.width)).toBeLessThanOrEqual(1);

  // Stripe: deployment and webhook health in Spanish, one fact per line.
  await page.getByRole("button", { name: /^Stripe EE\. UU\./ }).click();
  const status = page.locator(".stripe-status-grid");
  await expect(status).toContainText("DespliegueProducción");
  await expect(status).not.toContainText("APP_ENV");
  const health = page.locator(".stripe-webhook-health");
  await expect(health).toContainText("Último evento: checkout.session.completed · Procesado · 09/08/2026");
  await expect(health).not.toContainText("PROCESSED");
  await expect(health).not.toContainText("2026-08-09T15:30:00.000Z");
  const lines = await health.locator(".stripe-webhook-health-detail > *").evaluateAll((elements) =>
    elements.map((element) => Math.round(element.getBoundingClientRect().top))
  );
  expect(lines).toHaveLength(3);
  expect(new Set(lines).size).toBe(3);

  // An upload button keeps its icon on the same line as its text.
  const iconBesideText = (element: HTMLElement) => {
    const icon = element.querySelector("svg")!.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    return getComputedStyle(element).display.endsWith("flex") && box.height === 40 && icon.bottom <= box.bottom && icon.top >= box.top
      && Math.abs(icon.top + icon.height / 2 - (box.top + box.height / 2)) <= 1;
  };

  // Marca: the logo upload is a button like the certificate one, the name field keeps
  // its own height, and the admin logo is previewed on the dark surface it is used on.
  await page.getByRole("button", { name: /^Marca/ }).click();
  const uploads = page.locator("label.file-upload-button");
  await expect(uploads).toHaveCount(2);
  expect(await uploads.first().evaluate((element) => {
    const style = getComputedStyle(element);
    return { border: style.borderTopWidth, height: element.getBoundingClientRect().height, weight: style.fontWeight };
  })).toEqual({ border: "1px", height: 40, weight: "750" });
  expect(await uploads.first().evaluate(iconBesideText)).toBe(true);
  expect((await page.getByLabel("Nombre de la organización").boundingBox())!.height).toBe(40);
  const previews = page.locator(".branding-logo-preview");
  const backgrounds = await previews.evaluateAll((elements) => elements.map((element) => getComputedStyle(element).backgroundColor));
  expect(backgrounds[0]).toBe(await page.locator("aside.sidebar").evaluate((element) => getComputedStyle(element).backgroundColor));
  expect(backgrounds[1]).toBe("rgb(255, 255, 255)");

  // Ministerio de Hacienda: a label outside a <label> has the same weight as one inside.
  await page.getByRole("button", { name: /^Ministerio de Hacienda/ }).click();
  const certificateLabel = page.locator(".credential-field-label > span", { hasText: "Certificado firmador" });
  expect(await certificateLabel.evaluate((element) => {
    const style = getComputedStyle(element);
    return { size: style.fontSize, weight: style.fontWeight };
  })).toEqual({ size: "12px", weight: "650" });
  await expect(page.getByRole("textbox", { name: "Certificado firmador del Ministerio de Hacienda" })).toBeVisible();
  expect(await page.locator("label.file-upload-button", { hasText: "Reemplazar certificado" }).evaluate(iconBesideText)).toBe(true);
  const help = page.locator(".credential-field-block > small", { hasText: "Este campo es para reemplazar el certificado" }).first();
  expect(await help.evaluate((element) => getComputedStyle(element).fontSize)).toBe("12px");
});
