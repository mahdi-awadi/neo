// The one test helper for console state changes (ADR-0102): the session cookie, the CSRF token of that session
// and the JSON body type. Tokens are computed at run time from the session store; no literal tokens in tests.
import type { SessionStore } from "../../src/engine/web-session";

/** The session token inside a `neo_session=<value>` cookie pair. */
export function sessionTokenOf(cookie: string): string {
  return decodeURIComponent(cookie.slice(cookie.indexOf("=") + 1));
}

/** The CSRF token the console would hold for this cookie. */
export function csrfOf(sessions: Pick<SessionStore, "csrf">, cookie: string): string {
  return sessions.csrf(sessionTokenOf(cookie));
}

/** Headers for a console state change: cookie, `x-neo-csrf` and a JSON body; `extra` wins. */
export function consoleHeaders(cookie: string, token: string, extra: Record<string, string> = {}): Record<string, string> {
  return { cookie, "x-neo-csrf": token, "content-type": "application/json", ...extra };
}
