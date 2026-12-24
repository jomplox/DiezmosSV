import { describe, expect, it, vi } from "vitest";
import type { AuthUser, Role } from "../../src/worker/services/auth";
import { dispatchRoutes, type ProtectedContext, type RoutableContext, type Route } from "../../src/worker/routes/router";

const user: AuthUser = {
  id: "user-1",
  email: "user@example.org",
  name: "User",
  role: "OWNER"
};

function context(input: { method?: string; pathname?: string } = {}): RoutableContext {
  return {
    request: new Request(`https://example.org${input.pathname ?? "/api/example"}`, {
      method: input.method ?? "GET"
    }),
    pathname: input.pathname ?? "/api/example",
    user,
    actor: null,
    params: []
  };
}

const reached = async () => new Response("reached");

describe("dispatchRoutes", () => {
  it("exposes regular expression capture groups as params", async () => {
    const response = await dispatchRoutes(
      [{
        method: "GET",
        pattern: /^\/api\/documents\/([^/]+)\/(\d+)$/,
        public: true,
        handler: async (ctx) => new Response(ctx.params.join(":"))
      }],
      context({ pathname: "/api/documents/invoice/42" }),
      vi.fn()
    );

    await expect(response?.text()).resolves.toBe("invoice:42");
  });

  it("uses the first matching entry in declaration order", async () => {
    const response = await dispatchRoutes(
      [
        { method: "GET", pattern: "/api/example", public: true, handler: async () => new Response("first") },
        { method: "GET", pattern: "/api/example", public: true, handler: async () => new Response("second") }
      ],
      context(),
      vi.fn()
    );

    await expect(response?.text()).resolves.toBe("first");
  });

  it("answers null for a path no entry has, without authorizing", async () => {
    const authorize = vi.fn();

    await expect(dispatchRoutes(
      [{ method: "GET", pattern: "/api/other", role: "ADMIN", handler: reached }],
      context(),
      authorize
    )).resolves.toBeNull();
    expect(authorize).not.toHaveBeenCalled();
  });

  it("hands a protected handler the actor its fixed or computed role authorized", async () => {
    const actor = { ...user, id: "actor-1" };
    const authorize = vi.fn(() => actor);

    for (const role of ["ADMIN", (): Role => "OPERATOR"] as const) {
      const response = await dispatchRoutes(
        [{ method: "GET", pattern: "/api/example", role, handler: async (ctx) => new Response(ctx.actor.id) }],
        context(),
        authorize
      );
      await expect(response?.text()).resolves.toBe("actor-1");
    }
    expect(authorize.mock.calls).toEqual([[user, "ADMIN"], [user, "OPERATOR"]]);
  });

  it("does not run a handler its caller is refused", async () => {
    const handler = vi.fn(reached);
    const refuse = () => { throw new Error("refused"); };

    for (const method of ["GET", "POST"]) {
      await expect(dispatchRoutes(
        [{ method: "GET", pattern: "/api/example", role: "ADMIN", handler }],
        context({ method }),
        refuse
      )).rejects.toThrow("refused");
    }
    expect(handler).not.toHaveBeenCalled();
  });

  it("authorizes a method no entry takes for the path's first entry, then answers 405", async () => {
    const authorize = vi.fn(() => user);
    const response = await dispatchRoutes(
      [
        { method: "GET", pattern: "/api/example", role: "VIEWER", handler: reached },
        { method: "PUT", pattern: "/api/example", role: "OWNER", handler: reached }
      ],
      context({ method: "DELETE" }),
      authorize
    );

    expect(response?.status).toBe(405);
    expect(authorize.mock.calls).toEqual([[user, "VIEWER"]]);
  });
});

// What the entry type refuses. `npm run typecheck` checks it: an unused @ts-expect-error fails.
const pattern = "/api/example";
const refusedByType: Route<RoutableContext>[] = [
  // @ts-expect-error no method
  { pattern, role: "OWNER", handler: reached },
  // @ts-expect-error neither a role nor the public marker
  { method: "GET", pattern, handler: reached },
  // @ts-expect-error both a role and the public marker
  { method: "GET", pattern, public: true, role: "OWNER", handler: reached },
  // @ts-expect-error a role that can be null
  { method: "GET", pattern, role: () => null, handler: reached },
  // @ts-expect-error a handler that needs an actor, in a public entry
  { method: "GET", pattern, public: true, handler: async (ctx: ProtectedContext<RoutableContext>) => new Response(ctx.actor.id) }
];
void refusedByType;
