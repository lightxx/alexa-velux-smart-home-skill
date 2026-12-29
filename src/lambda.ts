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
import { stopEndpoints, stopPlans } from "./shutter-stops.js";
import { createShutterClient } from "./shutter-api.js";
import { controlShutter, shutterError } from "./shutter-control.js";
import { endpointSeeds } from "./endpoint-identity.js";
import { activate, createSceneSender, sceneEndpoints, sceneError, sceneTarget, type SceneSender } from "./scenes.js";
import type { AlexaConfig, LinkProvider } from "./http.js";
import { service, required } from "./service.js";
import { createVeluxDirectory, type DeviceDirectory } from "./velux-directory.js";
import { Provider } from "./provider.js";
import { simulation } from "./simulation.js";
import { nowSeconds } from "./store.js";

export function hostedService(config: { alexa: AlexaConfig }, broker: Broker, provider: LinkProvider,
                              directory: DeviceDirectory = createVeluxDirectory(), sendScene?: SceneSender,
                              shutters = createShutterClient()) {
  if (!provider.signIn) throw new Error("Hosted provider requires sign-in");
  const consent = new HostedConsent(config.alexa, broker, directory, (u, p) => provider.signIn!(u, p), !!sendScene);
  return {
    http: service(config, broker, provider, consent),
    activate: (directive: Directive) => activate(directive, broker, directory, sendScene, shutters),
    control: async (directive: Directive) => {
      const result = await controlShutter(directive, broker, directory, shutters);
      // Only record known operations and locally generated outcomes. Never log the directive or position.
      const name = directive.header?.name;
      const operation = name === "ReportState" || name === "SetRangeValue" || name === "AdjustRangeValue"
        ? name : "unknown";
      const { header, payload } = result.event;
      console.info("hosted.directive", operation, "type" in payload ? payload.type : header.name);
      return result;
    },
    discover: (directive: Directive) => discover(directive, broker, async (link, access, language, approved, approvedSet) => {
      const entries = await directory(access);
      const seeds = await endpointSeeds(broker.store, link, entries);
      const target = sendScene && sceneTarget(entries);
      const seed = target && seeds.get(target.identity);
      const scenes = target && seed && target.fingerprint === approved ? sceneEndpoints(seed, target, language) : [];
      const reserved = scenes.map(scene => scene.friendlyName);
      const endpoints = hostedEndpoints(seeds, entries, language, reserved, approvedSet);
      const stops = stopEndpoints(stopPlans(seeds, entries, approvedSet), language, endpoints, reserved);
      console.info("hosted.discovery", JSON.stringify({
        gateways: endpoints.filter(endpoint => endpoint.displayCategories.includes("HUB")).length,
        shutters: endpoints.filter(endpoint => endpoint.displayCategories.includes("EXTERIOR_BLIND")).length,
        controllable: endpoints.filter(endpoint => endpoint.capabilities.some(c => c.interface === "Alexa.RangeController")).length,
        inventoryGateways: entries.filter(entry => entry.kind === "Gateway").length,
        homesReusingIds: [...seeds.values()].filter(value => value !== link).length,
        ...(sendScene && { scenes: scenes.length, scenesAvailable: !!target }),
        unknownMotors: entries.filter(entry => entry.kind === "Antrieb").length }));
      return [...endpoints, ...scenes, ...stops];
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
  const store = new DynamoStore(ddb, required("LINKING_TABLE"));
  const devices = simulation(config.reviewDigest, nowSeconds, store,
    new Provider(config.provider, nowSeconds), createVeluxDirectory());
  const broker = new Broker(store, new KmsVault(kms, required("LINKING_KEY_ARN"), required("STAGE")),
    devices.provider, nowSeconds);
  const send = config.provider.appVersion ? devices.scenes(createSceneSender(config.provider.appVersion)) : undefined;
  cached = { handler: hostedService(config, broker, devices.provider, devices.directory, send,
    devices.shutters(createShutterClient())), until: nowSeconds() + 300 };
  return cached.handler;
}

export function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2>;
export function handler(event: { directive: Directive }): Promise<Awaited<ReturnType<typeof discover | typeof activate | typeof controlShutter>>>;
export async function handler(event: APIGatewayProxyEventV2 | { directive: Directive }) {
  try {
    const routes = await configured();
    if ("requestContext" in event) return await routes.http(event);
    if (event.directive?.header?.namespace === "Alexa.SceneController") return await routes.activate(event.directive);
    if (isShutterRequest(event.directive)) return await routes.control(event.directive);
    return await routes.discover(event.directive);
  } catch {
    // Never log event bodies, authorization headers, callback URLs or SDK error objects.
    if ("directive" in event && isShutterRequest(event.directive)) return shutterError(event.directive, "INTERNAL_ERROR");
    if ("directive" in event) return event.directive?.header?.namespace === "Alexa.SceneController"
      ? sceneError(event.directive, "INTERNAL_ERROR") : discoveryError("INTERNAL_ERROR");
    return { statusCode: 503, headers: { "cache-control": "no-store" }, body: "Service unavailable" };
  }
}

function isShutterRequest(directive?: Directive) {
  const header = directive?.header;
  return header?.namespace === "Alexa.RangeController" || (header?.namespace === "Alexa" && header.name === "ReportState");
}
