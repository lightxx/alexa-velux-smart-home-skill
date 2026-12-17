// Change this value when the scope or wording of the device notice changes.
export const DEVICE_NOTICE = "device-list-v1";

export const escape = (v: string) => v.replaceAll("&", "&amp;").replaceAll('"', "&quot;")
  .replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export class BadRequest extends Error {}
export function fields(params: URLSearchParams) {
  const found = new Set<string>();
  for (const [k] of params) {
    if (found.has(k)) throw new BadRequest();
    found.add(k);
  }
  return (key: string) => params.get(key) ?? "";
}

export function destination(redirect: string, state: string, key: "code" | "error", value: string) {
  const url = new URL(redirect);
  url.searchParams.set("state", state);
  url.searchParams.set(key, value);
  return url.href;
}

export function browserCookie(cookie: string) {
  return /(?:^|;\s*)__Host-link=([\w-]{43})(?:;|$)/.exec(cookie)?.[1];
}

export function returnToAlexa(location: string, status = 302) {
  return new Response(null, { status, headers: {
    location, "set-cookie": "__Host-link=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax",
  } });
}
