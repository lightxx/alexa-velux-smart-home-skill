import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import type { Broker } from "./broker.js";
import type { HostedConsent } from "./consent.js";
import { Linking, type AlexaConfig, type LinkProvider } from "./http.js";

export function service(config: { alexa: AlexaConfig }, broker: Broker, provider: LinkProvider,
                        consent?: HostedConsent) {
  const routes = new Linking(config.alexa, broker, provider, consent);
  return async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> => {
    const headers = new Headers();
    for (const [k,v] of Object.entries(event.headers)) if (v !== undefined) headers.set(k,v);
    if (event.cookies) headers.set("cookie", event.cookies.join("; "));
    const { rawPath, rawQueryString: query, requestContext: { http: { method } } } = event;
    if ((!/^\/oauth\/[a-z]+$/.test(rawPath) && !(provider.homePage && rawPath === "/")) ||
        headers.get("host") !== new URL(config.alexa.origin).host)
      return { statusCode: 400 };
    const request = new Request(config.alexa.origin + rawPath + (query ? "?" + query : ""), {
      method, headers, body: method !== "POST" ? undefined :
        Buffer.from(event.body ?? "", event.isBase64Encoded ? "base64" : "utf8"),
    });
    const result = await routes.handle(request);
    const cookies = result.headers.getSetCookie();
    result.headers.delete("set-cookie");
    return { statusCode: result.status, headers: Object.fromEntries(result.headers), cookies, body: await result.text() };
  };
}

export function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error("Missing configuration");
  return value;
}
