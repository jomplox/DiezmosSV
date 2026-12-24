import { sha256Hex, utf8Bytes } from "../utils/encoding";

// One window for every throttled way into an account: signing in, resetting a password
// and creating the first owner.
const AUTH_THROTTLE_WINDOW_MINUTES = 15;

export function authThrottleSinceIso(): string {
  return new Date(Date.now() - AUTH_THROTTLE_WINDOW_MINUTES * 60_000).toISOString();
}

export function authThrottleExpiresIso(): string {
  return new Date(Date.now() + AUTH_THROTTLE_WINDOW_MINUTES * 60_000).toISOString();
}

export async function rateLimitKey(value: string | null): Promise<string> {
  return sha256Hex(utf8Bytes(value?.trim() || "unknown"));
}
