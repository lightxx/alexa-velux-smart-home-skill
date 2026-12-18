// Add the website to an existing hosted API. No app routes, skill endpoints,
// deployment stage, domain, Lambda, policy or secret in that stack are updated.
import { bundle } from "./bundle.mjs";
import { mkdir, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";

const ref = Ref => ({ Ref });
const attr = (name, field = "Arn") => ({ "Fn::GetAtt": [name, field] });
const sub = value => ({ "Fn::Sub": value });
const resource = (Type, Properties) => ({ Type: "AWS::" + Type, Properties });
const allow = (Action, Resource) => ({ Effect: "Allow", Action, Resource });
const records = (actions, keys) => ({
  ...allow(actions.map(a => "dynamodb:" + a), sub("arn:aws:dynamodb:${AWS::Region}:${AWS::AccountId}:table/${TableName}")),
  Condition: { "ForAllValues:StringLike": { "dynamodb:LeadingKeys": keys.map(k => k + "#*") } },
});
const permission = path => resource("Lambda::Permission", {
  FunctionName: ref("Portal"), Action: "lambda:InvokeFunction", Principal: "apigateway.amazonaws.com",
  SourceArn: sub("arn:aws:execute-api:${AWS::Region}:${AWS::AccountId}:${HttpApi}/*/" + path),
});
const routes = ["GET /", "GET /portal/start", "GET /portal/leave", "POST /portal/authorize",
  "GET /portal/consent", "POST /portal/consent", "GET /portal/unavailable", "POST /portal/manage",
  "GET /portal/amazon", "GET /portal/status", "POST /portal/status", "GET /portal/cancelled", "GET /portal/problem"];
const parameter = { Type: "String" };
const template = {
  AWSTemplateFormatVersion: "2010-09-09",
  Parameters: {
    HttpApi: parameter, TableName: parameter, KeyArn: parameter, ConfigArn: parameter, EncryptionStage: parameter,
    SkillId: { ...parameter, AllowedPattern: "amzn1[.]ask[.]skill[.][a-f0-9-]{36}" },
    SkillStage: { ...parameter, Default: "development", AllowedValues: ["development", "live"] },
  },
  Resources: {
    Amazon: resource("SecretsManager::Secret", { Description: "Website linking credentials issued by Amazon" }),
    Logs: resource("Logs::LogGroup", { LogGroupName: sub("/aws/lambda/${AWS::StackName}"), RetentionInDays: 7 }),
    Role: resource("IAM::Role", {
      AssumeRolePolicyDocument: { Version: "2012-10-17", Statement: [
        { Effect: "Allow", Principal: { Service: "lambda.amazonaws.com" }, Action: "sts:AssumeRole" }] },
      Policies: [{ PolicyName: "PortalLinking", PolicyDocument: { Version: "2012-10-17", Statement: [
        allow(["logs:CreateLogStream", "logs:PutLogEvents"], attr("Logs")),
        allow("secretsmanager:GetSecretValue", [ref("ConfigArn"), ref("Amazon")]),
        allow(["kms:Encrypt", "kms:Decrypt"], ref("KeyArn")),
        records(["GetItem", "PutItem", "DeleteItem"], ["flow", "consent", "code", "amazon", "dashboard", "customer"]),
        records(["GetItem", "DeleteItem"], ["link"]),
      ] } }],
    }),
    Portal: resource("Lambda::Function", {
      FunctionName: ref("AWS::StackName"), Role: attr("Role"), MemorySize: 512, Runtime: "nodejs24.x", Timeout: 15,
      Handler: "index.handler", Code: { ZipFile: "exports.handler=async()=>({statusCode:503})" },
      Environment: { Variables: { STAGE: ref("EncryptionStage"), LINKING_TABLE: ref("TableName"),
        LINKING_KEY_ARN: ref("KeyArn"), LINKING_SECRET_ARN: ref("ConfigArn"), PORTAL_SECRET_ARN: ref("Amazon"),
        PORTAL_SKILL_ID: ref("SkillId"), PORTAL_STAGE: ref("SkillStage") } },
    }),
    HomePermission: permission("GET/"),
    PortalPermission: permission("*/portal/*"),
    Integration: resource("ApiGatewayV2::Integration", { ApiId: ref("HttpApi"), IntegrationType: "AWS_PROXY",
      IntegrationUri: attr("Portal"), PayloadFormatVersion: "2.0", TimeoutInMillis: 14000 }),
    ...Object.fromEntries(routes.map(RouteKey => [RouteKey.replace(/[^A-Za-z]/g, "") + "Route",
      resource("ApiGatewayV2::Route", {
        ApiId: ref("HttpApi"), RouteKey, Target: sub("integrations/${Integration}"),
      })])),
  },
  Outputs: { PortalSecretArn: { Value: ref("Amazon") }, FunctionArn: { Value: attr("Portal") } },
};

const out = ".local/portal-release";
await mkdir(out, { recursive: true, mode: 0o700 });
const code = await bundle("src/portal-lambda.ts");
if (code.includes("127.0.0.1:4178") || code.includes("amazon-code")) throw new Error("Unexpected preview code");
await writeFile(out + "/index.js", code);
await writeFile(out + "/portal-stack.json", JSON.stringify(template));
execFileSync("zip", ["-q", "-X", "portal-function.zip", "index.js"], { cwd: out });
console.log("Portal routes:", routes.length, "· bundle bytes:", Buffer.byteLength(code));
