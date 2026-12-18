// Private test stack entry point. The normal account-linking service does not import it.
import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { discover as discoverGateways, gatewayEndpoints, type Directive } from "./discovery.js";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { KMSClient } from "@aws-sdk/client-kms";
import { LambdaClient, InvokeCommand } from "@aws-sdk/client-lambda";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { DynamoStore, KmsVault } from "./aws.js";
import { Broker, InvalidGrant } from "./broker.js";
import { Relink } from "./provider.js";
import { nowSeconds, type ProviderTokens } from "./store.js";
import { service, required } from "./service.js";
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
  return gatewayEndpoints(link, gatewayIds);
}

export async function discover(directive: Directive, broker: Broker, read = gateways) {
  const result = await discoverGateways(directive, broker, (link, access) => read(link, access));
  const payload = result.event.payload;
  if ("endpoints" in payload) console.info("dev.discovery.success", payload.endpoints.length);
  else console.info("dev.discovery.failed", payload.type === "INVALID_AUTHORIZATION_CREDENTIAL" ? "grant" : "service");
  return result;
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
