import { randomUUID } from "node:crypto";
import { Broker, InvalidGrant } from "./broker.js";
import { hash } from "./store.js";
import type { Language } from "./web/i18n.js";

export function gatewayEndpoints(link: string, gatewayIds: string[]) {
  return gatewayIds.map((id, i) => ({
    endpointId: "gateway-" + hash(link + "/" + id),
    manufacturerName: "VELUX", description: "VELUX ACTIVE Gateway",
    friendlyName: gatewayIds.length === 1 ? "VELUX Gateway" : "VELUX Gateway " + (i + 1),
    displayCategories: ["HUB"], cookie: {},
    capabilities: [{ type: "AlexaInterface", interface: "Alexa", version: "3" }],
  }));
}

type Scope = { token?: string; type?: string };
export type Directive = {
  header?: { name?: string; namespace?: string; instance?: string; payloadVersion?: string; correlationToken?: string; messageId?: string };
  payload?: { scope?: Scope; rangeValue?: number; rangeValueDelta?: number; rangeValueDeltaDefault?: boolean };
  endpoint?: { endpointId?: string; scope?: Scope };
};
const respond = <T extends object>(namespace: string, name: string, payload: T) => ({
  event: { header: { namespace, name, messageId: randomUUID(), payloadVersion: "3" }, payload },
});
export const discoveryError = (type: string) => respond("Alexa", "ErrorResponse", { type, message: "Device discovery failed" });

export async function discover<T extends ReturnType<typeof gatewayEndpoints>>(directive: Directive, broker: Broker,
                               read: (link: string, access: string, language: Language,
                                      sceneTarget?: string, shutterSet?: string) => Promise<T>) {
  if (directive.header?.namespace !== "Alexa.Discovery" || directive.header.name !== "Discover" ||
      directive.header.payloadVersion !== "3") return discoveryError("INVALID_DIRECTIVE");
  const scope = directive.payload?.scope;
  if (scope?.type !== "BearerToken" || !scope.token) return discoveryError("INVALID_AUTHORIZATION_CREDENTIAL");
  try {
    const endpoints = await broker.withAccess(scope.token, read);
    return respond("Alexa.Discovery", "Discover.Response", { endpoints });
  } catch (error) {
    return discoveryError(error instanceof InvalidGrant ? "INVALID_AUTHORIZATION_CREDENTIAL" : "INTERNAL_ERROR");
  }
}
