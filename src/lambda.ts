import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { KMSClient } from "@aws-sdk/client-kms";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { DynamoStore, KmsVault } from "./aws.js";
import { Broker } from "./broker.js";
import { HostedConsent } from "./consent.js";
import { discover, discoveryError, type Directive } from "./discovery.js";
import { hostedEndpoints } from "./shutters.js";
import { activate, createSceneSender, sceneEndpoints, sceneError, sceneTarget, type SceneSender } from "./scenes.js";
import type { AlexaConfig, LinkProvider } from "./http.js";
import { service, required } from "./service.js";
import { createVeluxDirectory, type DeviceDirectory } from "./velux-directory.js";
import { Provider } from "./provider.js";
import { nowSeconds } from "./store.js";

export function hostedService(config: { alexa: AlexaConfig }, broker: Broker, provider: LinkProvider,
                              directory: DeviceDirectory = createVeluxDirectory(), sendScene?: SceneSender) {
  if (!provider.signIn) throw new Error("Hosted provider requires sign-in");
  const consent = new HostedConsent(config.alexa, broker, directory, (u, p) => provider.signIn!(u, p), !!sendScene);
  return {
    http: service(config, broker, provider, consent),
    activate: (directive: Directive) => activate(directive, broker, directory, sendScene),
    discover: (directive: Directive) => discover(directive, broker, async (link, access, language, approved) => {
      const entries = await directory(access);
      const target = sendScene && sceneTarget(entries);
      const scenes = target && target.fingerprint === approved ? sceneEndpoints(link, target, language) : [];
      const endpoints = hostedEndpoints(link, entries, language, scenes.map(scene => scene.friendlyName));
      const gateways = entries.filter(entry => entry.kind === "Gateway").length;
      console.info("hosted.discovery", JSON.stringify({ gateways, shutters: endpoints.length - gateways,
        ...(sendScene && { scenes: scenes.length, scenesAvailable: !!target }),
        unknownMotors: entries.filter(entry => entry.kind === "Antrieb").length }));
      return [...endpoints, ...scenes];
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
  const send = config.provider.appVersion ? createSceneSender(config.provider.appVersion) : undefined;
  cached = { handler: hostedService(config, broker, provider, createVeluxDirectory(), send), until: nowSeconds() + 300 };
  return cached.handler;
}

export function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2>;
export function handler(event: { directive: Directive }): Promise<Awaited<ReturnType<typeof discover | typeof activate>>>;
export async function handler(event: APIGatewayProxyEventV2 | { directive: Directive }) {
  try {
    const routes = await configured();
    if ("requestContext" in event) return await routes.http(event);
    if (event.directive?.header?.namespace === "Alexa.SceneController") return await routes.activate(event.directive);
    return await routes.discover(event.directive);
  } catch {
    // Never log event bodies, authorization headers, callback URLs or SDK error objects.
    if ("directive" in event) return event.directive?.header?.namespace === "Alexa.SceneController"
      ? sceneError(event.directive, "INTERNAL_ERROR") : discoveryError("INTERNAL_ERROR");
    return { statusCode: 503, headers: { "cache-control": "no-store" }, body: "Service unavailable" };
  }
}
