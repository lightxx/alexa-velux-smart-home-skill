import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { KMSClient } from "@aws-sdk/client-kms";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { DynamoStore, KmsVault } from "./aws.js";
import { Broker } from "./broker.js";
import { Linking, type AlexaConfig, type LinkProvider } from "./http.js";
import { Provider } from "./provider.js";
import { nowSeconds } from "./store.js";

export function service(config: { alexa: AlexaConfig }, broker: Broker, provider: LinkProvider) {
  const routes = new Linking(config.alexa, broker, provider);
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

const secrets = new SecretsManagerClient({});
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const kms = new KMSClient({});
let cached: { handler: ReturnType<typeof service>; until: number } | undefined;

async function configured() {
  if (cached && cached.until > nowSeconds()) return cached.handler;
  const { SecretString } = await secrets.send(new GetSecretValueCommand({ SecretId: required("LINKING_SECRET_ARN") }));
  const config = JSON.parse(SecretString!);
  const provider = new Provider(config.provider, nowSeconds);
  const broker = new Broker(new DynamoStore(ddb, required("LINKING_TABLE")),
    new KmsVault(kms, required("LINKING_KEY_ARN"), required("STAGE")), provider, nowSeconds);
  cached = { handler: service(config, broker, provider), until: nowSeconds() + 300 };
  return cached.handler;
}

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
  try {
    return await (await configured())(event);
  } catch {
    // Never log event bodies, authorization headers, callback URLs or SDK error objects.
    return { statusCode: 503, headers: { "cache-control": "no-store" }, body: "Service unavailable" };
  }
}
