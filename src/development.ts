// Private test stack entry point. The normal account-linking service does not import it.
import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { randomUUID } from "node:crypto";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { KMSClient } from "@aws-sdk/client-kms";
import { LambdaClient, InvokeCommand } from "@aws-sdk/client-lambda";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { DynamoStore, KmsVault } from "./aws.js";
import { Broker, InvalidGrant } from "./broker.js";
import { Relink } from "./provider.js";
import { hash, nowSeconds, type ProviderTokens } from "./store.js";
import { service, required } from "./lambda.js";
import { DevelopmentPairing } from "./pairing.js";
import { inventory } from "./inventory.js";

const lambda = new LambdaClient({ maxAttempts: 1 });
async function refresh(old: string): Promise<ProviderTokens> {
  const response = await lambda.send(new InvokeCommand({
    FunctionName: required("REFRESH_FUNCTION"), Payload: Buffer.from(JSON.stringify({ refresh: old })),
  }), { abortSignal: AbortSignal.timeout(10500) });
  if (response.FunctionError || !response.Payload) throw new Error();
  const result = JSON.parse(Buffer.from(response.Payload).toString());
  if (result.error === "invalid_grant") throw new Relink();
  if (!result.access || !result.refresh || !Number.isSafeInteger(result.expires) ||
      result.expires <= nowSeconds()) throw new Error();
  return { access: result.access, refresh: result.refresh, expires: result.expires };
}

export async function gateways(link: string, access: string, transport: typeof fetch = fetch) {
  const { gatewayIds } = await inventory(access, transport);
  return gatewayIds.map((id, i) => ({
    endpointId: "gateway-" + hash(link + "/" + id),
    manufacturerName: "VELUX", description: "VELUX ACTIVE Gateway",
    friendlyName: gatewayIds.length === 1 ? "VELUX Gateway" : "VELUX Gateway " + (i + 1),
    displayCategories: ["HUB"], cookie: {},
    capabilities: [{ type: "AlexaInterface", interface: "Alexa", version: "3" }],
  }));
}

type Directive = { header?: { name?: string; namespace?: string; payloadVersion?: string };
  payload?: { scope?: { token?: string; type?: string } } };
export async function discover(directive: Directive, broker: Broker, read = gateways) {
  const respond = (namespace: string, name: string, payload: object) => ({
    event: { header: { namespace, name, messageId: randomUUID(), payloadVersion: "3" }, payload },
  });
  const fail = (type: string) => respond("Alexa", "ErrorResponse", { type, message: "Gateway discovery failed" });
  if (directive.header?.namespace !== "Alexa.Discovery" || directive.header.name !== "Discover" ||
      directive.header.payloadVersion !== "3") return fail("INVALID_DIRECTIVE");
  const scope = directive.payload?.scope;
  if (scope?.type !== "BearerToken" || !scope.token) return fail("INVALID_AUTHORIZATION_CREDENTIAL");
  try {
    const endpoints = await broker.withAccess(scope.token, read);
    console.info("dev.discovery.success", endpoints.length);
    return respond("Alexa.Discovery", "Discover.Response", { endpoints });
  } catch (error) {
    console.info("dev.discovery.failed", error instanceof InvalidGrant ? "grant" : "service");
    return fail(error instanceof InvalidGrant ? "INVALID_AUTHORIZATION_CREDENTIAL" : "INTERNAL_ERROR");
  }
}

async function setup() {
  if (required("STAGE") !== "development") throw new Error();
  const store = new DynamoStore(DynamoDBDocumentClient.from(new DynamoDBClient({})), required("LINKING_TABLE"));
  const vault = new KmsVault(new KMSClient({}), required("LINKING_KEY_ARN"), "development");
  const broker = new Broker(store, vault, { refresh }, nowSeconds);
  const pairing = new DevelopmentPairing(store, vault, nowSeconds);
  const { SecretString } = await new SecretsManagerClient({}).send(
    new GetSecretValueCommand({ SecretId: required("LINKING_SECRET_ARN") }));
  const alexa = { brand: "VELUX Verbindungstest", origin: required("LINKING_ORIGIN"), clientId: "velux-dev-alexa",
    clientSecret: SecretString!, redirects: JSON.parse(required("REDIRECTS_JSON")) as string[] };
  const domain = process.env.LINKING_DOMAIN;
  const custom = domain && service({ alexa: { ...alexa, origin: "https://" + domain } }, broker, pairing);
  const standard = service({ alexa }, broker, pairing);
  const serve = (event: APIGatewayProxyEventV2) =>
    custom && event.headers.host === domain ? custom(event) : standard(event);
  return { broker, serve, until: nowSeconds() + 300 };
}

let cached: Awaited<ReturnType<typeof setup>> | undefined;
export async function handler(event: APIGatewayProxyEventV2 | { directive: Directive }) {
  try {
    if (!cached || cached.until <= nowSeconds()) cached = await setup();
    if ("requestContext" in event) {
      const reply = await cached.serve(event);
      const path = ["/","/oauth/authorize","/oauth/callback","/oauth/token","/oauth/revoke"].includes(event.rawPath)
        ? event.rawPath : "unknown";
      console.info("dev.http", path, reply.statusCode);
      return reply;
    }
    if ("directive" in event) return await discover(event.directive, cached.broker);
  } catch (error) {
    console.info("dev.failure", error instanceof InvalidGrant ? "invalid" : "unavailable");
  }
  return { statusCode: 503, body: "Unavailable" };
}
