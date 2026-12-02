import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "@playwright/test";

test("reset fragments are scrubbed before mount and never enter request metadata", async ({ page }) => {
  const sentinel = "fragment-capability-sentinel";
  const observed: Array<{ url: string; referer: string }> = [];
  page.on("request", (request) => {
    observed.push({
      url: request.url(),
      referer: request.headers().referer ?? ""
    });
  });

  await page.goto(`/admin#reset=${sentinel}`);

  await expect(page).toHaveURL("http://127.0.0.1:8787/admin");
  await expect(page.getByPlaceholder("Nueva contraseña", { exact: true })).toBeVisible();
  expect(observed.some((request) => request.url.includes(sentinel) || request.referer.includes(sentinel))).toBe(false);
});

test("legacy query links remain usable but only the initial navigation carries the token", async ({ page }) => {
  const sentinel = "legacy-capability-sentinel";
  const observed: Array<{ url: string; referer: string; resourceType: string }> = [];
  page.on("request", (request) => {
    observed.push({
      url: request.url(),
      referer: request.headers().referer ?? "",
      resourceType: request.resourceType()
    });
  });

  await page.goto(`/admin?reset=${sentinel}&utm_source=email`);

  await expect(page).toHaveURL("http://127.0.0.1:8787/admin?utm_source=email");
  await expect(page.getByPlaceholder("Nueva contraseña", { exact: true })).toBeVisible();
  const carryingToken = observed.filter(
    (request) => request.url.includes(sentinel) || request.referer.includes(sentinel)
  );
  expect(carryingToken).toHaveLength(1);
  expect(carryingToken[0].resourceType).toBe("document");
  expect(carryingToken[0].referer).toBe("");
});

test("the real Worker serves document anti-framing and referrer headers", async ({ request }) => {
  const response = await request.get("/admin");

  expect(response.ok()).toBe(true);
  expect(response.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");
  expect(response.headers()["x-frame-options"]).toBe("DENY");
  expect(response.headers()["referrer-policy"]).toBe("no-referrer");

  // The donor pages n1co's embedded checkout returns to may be framed by this site only.
  const donor = await request.get("/");
  expect(donor.headers()["content-security-policy"]).toContain("frame-ancestors 'self'");
  expect(donor.headers()["x-frame-options"]).toBe("SAMEORIGIN");
  expect(donor.headers()["referrer-policy"]).toBe("no-referrer");
});

test("a different origin cannot embed the application document", async ({ page }) => {
  const appDocument = "http://127.0.0.1:8787/";
  // The embedding page has to be served from another origin. page.setContent() keeps the
  // origin of the document it replaces, so it would frame the donor page from its own
  // origin: the headers allow that, and the donor page then reloads itself at the top.
  const embedder = createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end(`<iframe title="blocked-app" src="${appDocument}"></iframe>`);
  });
  await new Promise<void>((resolve) => embedder.listen(0, "127.0.0.1", resolve));

  try {
    const served: Array<Record<string, string>> = [];
    const refused: string[] = [];
    page.on("response", (response) => {
      if (response.url() === appDocument) {
        served.push(response.headers());
      }
    });
    page.on("requestfailed", (request) => {
      if (request.url() === appDocument) {
        refused.push(request.failure()?.errorText ?? "");
      }
    });

    await page.goto(`http://127.0.0.1:${(embedder.address() as AddressInfo).port}/`);
    await expect(page.getByTitle("blocked-app")).toBeVisible();

    // The Worker answers the framed navigation, and the browser drops that answer
    // because of the headers it carries.
    await expect.poll(() => refused).toEqual(["net::ERR_BLOCKED_BY_RESPONSE"]);
    expect(served).toHaveLength(1);
    expect(served[0]["content-security-policy"]).toContain("frame-ancestors 'self'");
    expect(served[0]["x-frame-options"]).toBe("SAMEORIGIN");
    expect(
      page.frames().filter((frame) => frame.parentFrame()).map((frame) => frame.url())
    ).not.toContain(appDocument);
  } finally {
    await new Promise((resolve) => embedder.close(resolve));
  }
});
