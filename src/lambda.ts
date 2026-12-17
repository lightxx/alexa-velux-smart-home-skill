import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { KMSClient } from "@aws-sdk/client-kms";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { DynamoStore, KmsVault } from "./aws.js";
import { Broker } from "./broker.js";
import { HostedConsent } from "./consent.js";
import { discover, discoveryError, gatewayEndpoints, type Directive } from "./discovery.js";
import type { AlexaConfig, LinkProvider } from "./http.js";
import { service, required } from "./service.js";
import { createVeluxDirectory, readDirectory, type DeviceDirectory } from "./velux-directory.js";
import { Provider } from "./provider.js";
import { nowSeconds } from "./store.js";

export function hostedService(config: { alexa: AlexaConfig }, broker: Broker, provider: LinkProvider,
                              directory: DeviceDirectory = createVeluxDirectory()) {
  if (!provider.signIn) throw new Error("Hosted provider requires sign-in");
  const consent = new HostedConsent(config.alexa, broker, directory, (u, p) => provider.signIn!(u, p));
  return {
    http: service(config, broker, provider, consent),
    discover: (directive: Directive) => discover(directive, broker, async (link, access) => {
      const { gatewayIds } = await readDirectory(directory, access);
      return gatewayEndpoints(link, gatewayIds);
    }),
  };
}

const secrets = new SecretsManagerClient({});
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const kms = new KMSClient({});
let cached: { handler: ReturnType<typeof hostedService>; until: number } | undefined;

async function configured() {
  if (cached && cached.until > nowSeconds()) return cached.handler;
  const { SecretString } = await secrets.send(new GetSecretValueCommand({ SecretId: required("LINKING_SECRET_ARN") }));
  const config = JSON.parse(SecretString!);
  const provider = new Provider(config.provider, nowSeconds);
  const broker = new Broker(new DynamoStore(ddb, required("LINKING_TABLE")),
    new KmsVault(kms, required("LINKING_KEY_ARN"), required("STAGE")), provider, nowSeconds);
  cached = { handler: hostedService(config, broker, provider), until: nowSeconds() + 300 };
  return cached.handler;
}

export function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2>;
export function handler(event: { directive: Directive }): ReturnType<typeof discover>;
export async function handler(event: APIGatewayProxyEventV2 | { directive: Directive }) {
  try {
    const routes = await configured();
    return "requestContext" in event ? await routes.http(event) : await routes.discover(event.directive);
  } catch {
    // Never log event bodies, authorization headers, callback URLs or SDK error objects.
    if ("directive" in event) return discoveryError("INTERNAL_ERROR");
    return { statusCode: 503, headers: { "cache-control": "no-store" }, body: "Service unavailable" };
  }
}
