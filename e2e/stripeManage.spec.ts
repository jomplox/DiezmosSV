import { expect, test, type Page } from "@playwright/test";

/**
 * The personal link in each monthly acknowledgment email opens
 * /donar/stripe/administrar#acceso=<token>. The token stays in the fragment, so
 * it reaches the Worker only in the body of the button's POST.
 */

const token = "e2eManageLinkFixture_".padEnd(43, "x");
const portalLinkApi = "**/api/donations/stripe/portal/link";

test.beforeEach(async ({ context }) => {
  await context.route("https://billing.stripe.test/**", (route) =>
    route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: "<html lang=\"es\"><body>Administración mensual simulada</body></html>" })
  );
});

test("the receipt link opens Spanish monthly management only when the donor asks", async ({ page }) => {
  const requestUrls: string[] = [];
  page.on("request", (request) => requestUrls.push(request.url()));
  let portalBody: unknown = null;
  await page.route(portalLinkApi, async (route) => {
    portalBody = route.request().postDataJSON();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ url: "https://billing.stripe.test/session/link_fixture" })
    });
  });

  await page.goto(`/donar/stripe/administrar#acceso=${token}`);
  await expect(page.getByRole("heading", { name: "Diezmos y Ofrendas" })).toBeVisible();
  await expect(page.getByText("Su entrega mensual", { exact: true })).toBeVisible();
  await expect(page.getByText(
    "Puede cambiar el método de su entrega mensual o cancelarla en la página segura de Stripe."
  )).toBeVisible();
  expect(portalBody).toBeNull();

  await Promise.all([
    page.waitForURL("https://billing.stripe.test/**"),
    page.getByRole("button", { name: "Administrar mi entrega mensual" }).click()
  ]);
  expect(portalBody).toEqual({ token });
  await expect(page.getByText("Administración mensual simulada")).toBeVisible();
  expect(requestUrls.filter((url) => url.includes(token))).toEqual([]);
});

test("an expired link points to the newest receipt and the support address", async ({ page }) => {
  await page.route(portalLinkApi, (route) => route.fulfill({
    status: 410,
    contentType: "application/json",
    body: JSON.stringify({ error: "stripe_portal_link_expired", message: "Este enlace ya venció." })
  }));

  await page.goto(`/donar/stripe/administrar#acceso=${token}`);
  await page.getByRole("button", { name: "Administrar mi entrega mensual" }).click();

  await expectExpired(page);
});

test("a link for a cancelled gift says so", async ({ page }) => {
  await page.route(portalLinkApi, (route) => route.fulfill({
    status: 409,
    contentType: "application/json",
    body: JSON.stringify({ error: "stripe_portal_link_canceled", message: "Esta entrega mensual ya fue cancelada." })
  }));

  await page.goto(`/donar/stripe/administrar#acceso=${token}`);
  await page.getByRole("button", { name: "Administrar mi entrega mensual" }).click();

  await expect(page.getByRole("alert")).toHaveText("Esta entrega mensual ya fue cancelada.");
  await expect(page.getByRole("button", { name: "Administrar mi entrega mensual" })).toHaveCount(0);
});

test("the Worker answers an unknown link as expired", async ({ page }) => {
  await page.goto(`/donar/stripe/administrar#acceso=${token}`);
  const [response] = await Promise.all([
    page.waitForResponse((candidate) => candidate.url().endsWith("/api/donations/stripe/portal/link")),
    page.getByRole("button", { name: "Administrar mi entrega mensual" }).click()
  ]);

  expect(response.status()).toBe(410);
  await expectExpired(page);
});

test("a link without its token never offers the button", async ({ page }) => {
  let portalCalls = 0;
  await page.route(portalLinkApi, (route) => {
    portalCalls += 1;
    return route.abort();
  });

  await page.goto("/donar/stripe/administrar");

  await expectExpired(page);
  expect(portalCalls).toBe(0);
});

async function expectExpired(page: Page): Promise<void> {
  const alert = page.getByRole("alert");
  await expect(alert).toContainText(
    "Este enlace ya venció. Use el enlace de su constancia mensual más reciente o escríbanos a"
  );
  await expect(alert.getByRole("link")).toHaveAttribute("href", /^mailto:.+@.+/);
  await expect(page.getByRole("button", { name: "Administrar mi entrega mensual" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Volver a Diezmos y Ofrendas" })).toBeVisible();
}
