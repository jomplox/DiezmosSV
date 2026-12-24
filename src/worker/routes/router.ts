import type { AuthUser, Role } from "../services/auth";
import { methodNotAllowed } from "../utils/http";

export type RouteMethod = "GET" | "HEAD" | "POST" | "PATCH" | "PUT" | "DELETE";

export interface RoutableContext {
  request: Request;
  pathname: string;
  user: AuthUser | null;
  actor: AuthUser | null;
  params: readonly string[];
}

/** What a protected handler receives: the dispatcher has already authorized the actor. */
export type ProtectedContext<TContext extends RoutableContext> = TContext & { actor: AuthUser };

interface RouteEntry {
  method: RouteMethod;
  pattern: RegExp | string;
}

/** Runs for anyone. A handler that needs its own verification does it itself. */
export interface PublicRoute<TContext extends RoutableContext> extends RouteEntry {
  public: true;
  role?: never;
  handler: (ctx: TContext) => Promise<Response>;
}

export interface ProtectedRoute<TContext extends RoutableContext> extends RouteEntry {
  public?: never;
  role: Role | ((ctx: TContext) => Role);
  handler: (ctx: ProtectedContext<TContext>) => Promise<Response>;
}

export type Route<TContext extends RoutableContext> = PublicRoute<TContext> | ProtectedRoute<TContext>;

export type AuthorizeRoute = (user: AuthUser | null, role: Role) => AuthUser;

function matchParams(pattern: RegExp | string, pathname: string): readonly string[] | null {
  if (typeof pattern === "string") return pathname === pattern ? [] : null;
  const match = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, "")).exec(pathname);
  return match ? match.slice(1) : null;
}

/**
 * Runs the first entry that takes the request's path and method. Null means no entry has
 * the path. A path whose entries take other methods answers 405, after authorizing the
 * caller for the first of those entries, so a protected path answers nobody without a session.
 */
export async function dispatchRoutes<TContext extends RoutableContext>(
  routes: readonly Route<TContext>[],
  context: TContext,
  authorize: AuthorizeRoute
): Promise<Response | null> {
  const authorizeFor = (route: ProtectedRoute<TContext>): AuthUser =>
    authorize(context.user, typeof route.role === "function" ? route.role(context) : route.role);

  let otherMethod: { route: Route<TContext>; params: readonly string[] } | null = null;
  for (const route of routes) {
    const params = matchParams(route.pattern, context.pathname);
    if (!params) continue;
    if (route.method !== context.request.method) {
      otherMethod ??= { route, params };
      continue;
    }

    context.params = params;
    if (route.public) return route.handler(context);
    return route.handler(Object.assign(context, { actor: authorizeFor(route) }));
  }

  if (!otherMethod) return null;
  context.params = otherMethod.params;
  if (!otherMethod.route.public) authorizeFor(otherMethod.route);
  return methodNotAllowed();
}
