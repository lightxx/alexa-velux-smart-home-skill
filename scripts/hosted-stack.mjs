// Hosted first-time linking stack. Routes src/lambda.ts, the credential flow:
// the user signs in with their VELUX email and password on the setup page, the
// service exchanges them for a provider grant server-side, discards the
// password, previews the account's devices and then links Alexa.
//
// This is a separate stack from the private invitation skill in dev-stack.mjs.
// Deploying it does not touch that skill. Pass a Hostname only once DNS and an
// ACM certificate for it exist, so the invitation skill keeps its domain until
// you decide to move it.
//
// The Alexa client and VELUX provider configuration live in the generated
// Secrets Manager secret as one JSON document; CloudFormation creates the
// secret empty so no credential passes through the template. Populate it with
// `aws secretsmanager put-secret-value` before the function can serve traffic
// (see docs/authentication-interface.md for the exact shape). Unlike the
// invitation skill, the hosted flow needs no Python refresh function: it
// renews provider tokens in process.
//
// The real handler bundle does not fit CloudFormation's 50 KB inline
// limit, so the template ships an inert placeholder and this script also writes
// a deployment zip. scripts/hosted-deploy.sh creates or updates the stack and
// then pushes the zip with `aws lambda update-function-code`. Re-running the
// CloudFormation deploy never reverts the code, because the template's inline
// placeholder is byte-for-byte identical every time.
import { bundle as bundleHandler } from "./bundle.mjs";
import { mkdir, writeFile } from "node:fs/promises";

const bundle = await bundleHandler("src/lambda.ts");

// A stored (uncompressed) single-file zip. Keeps the script free of any archiver
// dependency; AWS Lambda accepts the stored method.
const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function storedZip(filename, contents) {
  const nameBuf = Buffer.from(filename);
  const data = Buffer.from(contents);
  const crc = crc32(data), size = data.length;
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4);
  local.writeUInt32LE(crc, 14); local.writeUInt32LE(size, 18); local.writeUInt32LE(size, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
  central.writeUInt32LE(crc, 16); central.writeUInt32LE(size, 20); central.writeUInt32LE(size, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  const localRecord = Buffer.concat([local, nameBuf, data]);
  const centralRecord = Buffer.concat([central, nameBuf]);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(centralRecord.length, 12); end.writeUInt32LE(localRecord.length, 16);
  return Buffer.concat([localRecord, centralRecord, end]);
}

const ref = Ref => ({ Ref });
const attr = (resource, field = "Arn") => ({ "Fn::GetAtt": [resource, field] });
const sub = value => ({ "Fn::Sub": value });
const resource = (Type, Properties) => ({ Type: "AWS::" + Type, Properties });
const allow = (Action, Resource) => ({ Effect: "Allow", Action, Resource });
const log = name => resource("Logs::LogGroup", { LogGroupName: "/aws/lambda/" + name, RetentionInDays: 7 });
const role = (group, grants) => resource("IAM::Role", {
  AssumeRolePolicyDocument: { Version: "2012-10-17", Statement: [
    { Effect: "Allow", Principal: { Service: "lambda.amazonaws.com" }, Action: "sts:AssumeRole" }] },
  Policies: [{ PolicyName: "VeluxHosted", PolicyDocument: { Version: "2012-10-17",
    Statement: [allow(["logs:CreateLogStream", "logs:PutLogEvents"], attr(group)), ...grants] } }],
});
// Production has a separate API, function, key, table and client secret.
// The registered domain is managed independently from this stack.
const production = process.argv.includes("--production");
const name = production ? "velux-production" : "velux-linking";
const skillPattern = "amzn1[.]ask[.]skill[.][a-f0-9-]{36}";
const alexaPermission = parameter => resource("Lambda::Permission", {
  FunctionName: ref("Link"), Action: "lambda:InvokeFunction",
  Principal: "alexa-connectedhome.amazon.com", EventSourceToken: ref(parameter),
});
const template = {
  AWSTemplateFormatVersion: "2010-09-09",
  Parameters: {
    SkillId: { Type: "String", AllowedPattern: skillPattern },
    AdditionalSkillId: { Type: "String", Default: "", AllowedPattern: "^(" + skillPattern + ")?$" },
    Hostname: { Type: "String", Default: "", AllowedPattern: "^([a-z0-9.-]+)?$" },
    CertificateArn: { Type: "String", Default: "" },
  },
  Conditions: {
    CustomDomain: { "Fn::Not": [{ "Fn::Equals": [ref("Hostname"), ""] }] },
    AdditionalSkill: { "Fn::Not": [{ "Fn::Equals": [ref("AdditionalSkillId"), ""] }] },
  },
  Resources: {
    Records: resource("DynamoDB::Table", {
      BillingMode: "PAY_PER_REQUEST", AttributeDefinitions: [{ AttributeName: "pk", AttributeType: "S" }],
      KeySchema: [{ AttributeName: "pk", KeyType: "HASH" }],
      TimeToLiveSpecification: { AttributeName: "expiresAt", Enabled: true },
    }),
    Key: resource("KMS::Key", { Description: "VELUX hosted account linking", EnableKeyRotation: true,
      PendingWindowInDays: 7, KeyPolicy: { Version: "2012-10-17", Statement: [
        { Effect: "Allow", Principal: { AWS: sub("arn:aws:iam::${AWS::AccountId}:root") },
          Action: "kms:*", Resource: "*" },
      ] } }),
    // Created empty on purpose. Store one JSON document { alexa, provider } with
    // `aws secretsmanager put-secret-value`; no credential passes through this template.
    Secret: resource("SecretsManager::Secret", { Description: "VELUX hosted Alexa and provider configuration (JSON)" }),
    AuthLogs: log(name),
    LinkRole: role("AuthLogs", [
      allow(["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem"], attr("Records")),
      allow(["kms:Encrypt", "kms:Decrypt"], attr("Key")),
      allow("secretsmanager:GetSecretValue", ref("Secret")),
    ]),
    Api: resource("ApiGatewayV2::Api", { Name: name, ProtocolType: "HTTP" }),
    Stage: resource("ApiGatewayV2::Stage", { ApiId: ref("Api"), StageName: "$default", AutoDeploy: true,
      DefaultRouteSettings: { ThrottlingRateLimit: 5, ThrottlingBurstLimit: 10 } }),
    Domain: { Condition: "CustomDomain", ...resource("ApiGatewayV2::DomainName", {
      DomainName: ref("Hostname"), DomainNameConfigurations: [{
        EndpointType: "REGIONAL", CertificateArn: ref("CertificateArn"), SecurityPolicy: "TLS_1_2",
      }],
    }) },
    Mapping: { Condition: "CustomDomain", ...resource("ApiGatewayV2::ApiMapping", {
      ApiId: ref("Api"), Stage: ref("Stage"), DomainName: ref("Domain"),
    }) },
    Link: resource("Lambda::Function", {
      FunctionName: name, Role: attr("LinkRole"), MemorySize: 512, Runtime: "nodejs24.x", Timeout: 15,
      // Inert placeholder. scripts/hosted-deploy.sh replaces it with the real
      // bundle through `aws lambda update-function-code` after the stack exists.
      Handler: "index.handler", Code: { ZipFile: "exports.handler=async()=>({statusCode:503})" },
      Environment: { Variables: {
        STAGE: "production", LINKING_TABLE: ref("Records"), LINKING_KEY_ARN: attr("Key"),
        LINKING_SECRET_ARN: ref("Secret"),
      } },
    }),
    AlexaPermission: alexaPermission("SkillId"),
    AdditionalAlexaPermission: { Condition: "AdditionalSkill", ...alexaPermission("AdditionalSkillId") },
    ApiPermission: resource("Lambda::Permission", { FunctionName: ref("Link"), Action: "lambda:InvokeFunction",
      Principal: "apigateway.amazonaws.com", SourceArn: sub("arn:aws:execute-api:${AWS::Region}:${AWS::AccountId}:${Api}/*/*/oauth/*") }),
    Integration: resource("ApiGatewayV2::Integration", { ApiId: ref("Api"), IntegrationType: "AWS_PROXY",
      IntegrationUri: attr("Link"), PayloadFormatVersion: "2.0", TimeoutInMillis: 14000 }),
    ...Object.fromEntries(["GET /oauth/authorize", "POST /oauth/authorize", "GET /oauth/unavailable",
      "GET /oauth/consent", "POST /oauth/consent", "GET /oauth/callback", "POST /oauth/token", "POST /oauth/revoke"]
      .map((RouteKey, i) => ["Route" + i, resource("ApiGatewayV2::Route", {
      ApiId: ref("Api"), RouteKey, Target: sub("integrations/${Integration}"),
    })])),
  },
  Outputs: { Origin: { Value: attr("Api", "ApiEndpoint") }, FunctionArn: { Value: attr("Link") },
    ConfigSecretArn: { Value: ref("Secret") },
    CnameTarget: { Condition: "CustomDomain", Value: attr("Domain", "RegionalDomainName") } },
};
const body = JSON.stringify(template);
if (Buffer.byteLength(body) > 51200) throw new Error("CloudFormation inline template too large");
const out = production ? ".local/production" : ".local/deploy";
await mkdir(out, { recursive: true, mode: 0o700 });
await writeFile(out + "/hosted-stack.json", body);
await writeFile(out + "/hosted-function.zip", storedZip("index.js", bundle));
console.log("Hosted stack bytes:", Buffer.byteLength(body), "· function bundle bytes:", Buffer.byteLength(bundle));
