import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { KMSClient } from "@aws-sdk/client-kms";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { Amazon, type AmazonConfig } from "./amazon.js";
import { DynamoStore, KmsVault } from "./aws.js";
import { Broker, InvalidGrant } from "./broker.js";
import { HostedConsent } from "./consent.js";
import { BadRequest } from "./forms.js";
import { securityHeaders, type AlexaConfig } from "./http.js";
import { Portal } from "./portal.js";
import { https, Provider } from "./provider.js";
import { gateway, required } from "./service.js";
import { simulation } from "./simulation.js";
import { nowSeconds } from "./store.js";
import { createVeluxDirectory, type DeviceDirectory } from "./velux-directory.js";
import { languageFor } from "./web/i18n.js";

// Only this entry point can serve website setup. There are no Alexa directives,
// token endpoints, provider commands, or app-initiated OAuth routes here.
export function portalService(config: AlexaConfig, settings: AmazonConfig, broker: Broker,
                              provider: Pick<Provider, "signIn">, directory: DeviceDirectory,
                              scenes: boolean, transport: typeof fetch = fetch) {
  if (https(config.origin).origin !== config.origin) throw new Error("Invalid origin");
  const portal = new Portal(config, broker, new Amazon(settings, config.origin, transport));
  const consent = new HostedConsent(config, broker, directory, (u,p) => provider.signIn(u,p), scenes, portal);
  return gateway(config.origin, path => path === "/" || /^\/portal\/[a-z]+$/.test(path), async request => {
    const language = languageFor(request.headers.get("accept-language"));
    const url = new URL(request.url);
    let response: Response;
    try {
      if (url.search.length > 8192) throw new BadRequest();
      if (url.pathname === "/portal/authorize" && request.method === "POST")
        response = await consent.accept(language, request, url);
      else if (url.pathname === "/portal/consent")
        response = await consent.handle(language, request, url);
      else if (url.pathname === "/portal/unavailable" && request.method === "GET")
        response = await consent.unavailable(language, request, url);
      else response = await portal.handle(language, request, url);
    } catch (error) {
      if (error instanceof BadRequest || error instanceof InvalidGrant)
        response = Response.json({ error: "invalid_request" }, { status: 400 });
      else response = new Response(null, { status: 503 });
    }
    for (const [key, value] of Object.entries(securityHeaders)) response.headers.set(key, value);
    if (response.headers.get("content-type")?.startsWith("text/html")) {
      response.headers.set("content-language", language);
      response.headers.set("vary", "Accept-Language");
      response.headers.set("referrer-policy", "strict-origin");
      // Browsers apply form-action to each redirect. Login with Amazon can
      // forward /ap/oa to a regional sign-in host. Never expand the allowlist
      // on a page that accepts the VELUX password.
      const amazon = ["/", "/portal/consent"].includes(url.pathname)
        ? " https://www.amazon.com https://na.account.amazon.com https://eu.account.amazon.com https://fe.account.amazon.com"
        : "";
      response.headers.set("content-security-policy", securityHeaders["content-security-policy"]
        .replace("form-action 'none'", "form-action 'self'" + amazon));
    }
    return response;
  });
}

const secrets = new SecretsManagerClient({});
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const kms = new KMSClient({});
let cached: { handler: ReturnType<typeof portalService>; until: number } | undefined;

async function read(name: string) {
  const { SecretString } = await secrets.send(new GetSecretValueCommand({ SecretId: required(name) }));
  return JSON.parse(SecretString!);
}

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
  try {
    if (!cached || cached.until <= nowSeconds()) {
      const [config, settings] = await Promise.all([read("LINKING_SECRET_ARN"), read("PORTAL_SECRET_ARN")]);
      if (settings.skillId !== required("PORTAL_SKILL_ID") || settings.stage !== required("PORTAL_STAGE"))
        throw new Error("Mismatched portal configuration");
      const store = new DynamoStore(ddb, required("LINKING_TABLE"));
      const devices = simulation(config.reviewDigest, nowSeconds, store,
        new Provider(config.provider, nowSeconds), createVeluxDirectory());
      const broker = new Broker(store, new KmsVault(kms, required("LINKING_KEY_ARN"), required("STAGE")),
        devices.provider, nowSeconds);
      cached = { handler: portalService({ ...config.alexa, brand: "Velux Smart Home Skill" }, settings, broker,
        devices.provider, devices.directory, !!config.provider.appVersion), until: nowSeconds() + 120 };
    }
    return await cached.handler(event);
  } catch {
    return { statusCode: 503, headers: securityHeaders, body: "Service unavailable" };
  }
}
