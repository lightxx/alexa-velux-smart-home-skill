// Change this value when the scope or wording of the device notice changes.
export const DEVICE_NOTICE = "device-list-v3";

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

export function portalCookie(cookie: string) {
  const found = cookie.split(";").map(s => s.trim()).filter(s => s.startsWith("__Host-portal="));
  if (found.length === 1) return /^__Host-portal=([\w-]{43})$/.exec(found[0]!)?.[1];
}

export async function submission(request: Request, url: URL, origin: string, limit = 256) {
  if (request.method !== "POST" || request.headers.get("origin") !== origin || url.search ||
      request.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded")
    throw new BadRequest();
  const body = await request.text();
  if (body.length > limit) throw new BadRequest();
  const params = new URLSearchParams(body);
  fields(params);
  return params;
}

export function returnToAlexa(location: string, status = 302) {
  return new Response(null, { status, headers: {
    location, "set-cookie": "__Host-link=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax",
  } });
}
