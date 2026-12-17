// Development only. Creates an inert function until the ASK redirects are known.
import { build } from "esbuild";
import { mkdir, writeFile } from "node:fs/promises";

const bootstrap = process.argv.includes("--bootstrap");
const zipFile = bootstrap ? "exports.handler=async()=>({statusCode:503})" :
  (await build({ entryPoints: ["src/development.ts"], platform: "node", target: "node24",
    bundle: true, minify: true, format: "cjs", external: ["@aws-sdk/*"], write: false })).outputFiles[0].text;

const ref = Ref => ({ Ref });
const attr = (resource, field = "Arn") => ({ "Fn::GetAtt": [resource, field] });
const sub = value => ({ "Fn::Sub": value });
const resource = (Type, Properties) => ({ Type: "AWS::" + Type, Properties });
const allow = (Action, Resource) => ({ Effect: "Allow", Action, Resource });
const log = name => resource("Logs::LogGroup", { LogGroupName: "/aws/lambda/" + name, RetentionInDays: 7 });
const role = (group, grants) => resource("IAM::Role", {
  AssumeRolePolicyDocument: { Version: "2012-10-17", Statement: [
    { Effect: "Allow", Principal: { Service: "lambda.amazonaws.com" }, Action: "sts:AssumeRole" }] },
  Policies: [{ PolicyName: "VeluxDevelopment", PolicyDocument: { Version: "2012-10-17",
    Statement: [allow(["logs:CreateLogStream", "logs:PutLogEvents"], attr(group)), ...grants] } }],
});
const name = "velux-dev-linking", refresh = "velux-dev-refresh";
const template = {
  AWSTemplateFormatVersion: "2010-09-09",
  Parameters: {
    SkillId: { Type: "String", AllowedPattern: "amzn1[.]ask[.]skill[.][a-f0-9-]{36}" },
    Redirects: { Type: "String", Default: "[]" },
    Hostname: { Type: "String", Default: "", AllowedPattern: "^([a-z0-9.-]+)?$" },
    CertificateArn: { Type: "String", Default: "" },
  },
  Conditions: { CustomDomain: { "Fn::Not": [{ "Fn::Equals": [ref("Hostname"), ""] }] } },
  Resources: {
    Records: resource("DynamoDB::Table", {
      BillingMode: "PAY_PER_REQUEST", AttributeDefinitions: [{ AttributeName: "pk", AttributeType: "S" }],
      KeySchema: [{ AttributeName: "pk", KeyType: "HASH" }],
      TimeToLiveSpecification: { AttributeName: "expiresAt", Enabled: true },
    }),
    Key: resource("KMS::Key", { Description: "VELUX development account linking", EnableKeyRotation: true,
      PendingWindowInDays: 7, KeyPolicy: { Version: "2012-10-17", Statement: [
        { Effect: "Allow", Principal: { AWS: sub("arn:aws:iam::${AWS::AccountId}:root") },
          Action: "kms:*", Resource: "*" },
      ] } }),
    Secret: resource("SecretsManager::Secret", { Description: "Alexa development OAuth client",
      GenerateSecretString: { PasswordLength: 48, ExcludePunctuation: true } }),
    AuthLogs: log(name), RefreshLogs: log(refresh),
    RefreshRole: role("RefreshLogs", []),
    Refresh: resource("Lambda::Function", {
      FunctionName: refresh, Runtime: "python3.13", Role: attr("RefreshRole"), MemorySize: 512, Timeout: 10,
      Handler: "index.handler", Code: { ZipFile: "def handler(event, context): return {'error':'unconfigured'}" },
    }),
    LinkRole: role("AuthLogs", [
      allow(["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem"], attr("Records")),
      allow(["kms:Encrypt", "kms:Decrypt"], attr("Key")),
      allow("secretsmanager:GetSecretValue", ref("Secret")),
      allow("lambda:InvokeFunction", attr("Refresh")),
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
      Handler: "index.handler", Code: { ZipFile: zipFile }, Environment: { Variables: {
        STAGE: "development", LINKING_TABLE: ref("Records"), LINKING_KEY_ARN: attr("Key"),
        LINKING_SECRET_ARN: ref("Secret"), REFRESH_FUNCTION: ref("Refresh"),
        LINKING_ORIGIN: attr("Api", "ApiEndpoint"), REDIRECTS_JSON: ref("Redirects"), LINKING_DOMAIN: ref("Hostname"),
      } },
    }),
    AlexaPermission: resource("Lambda::Permission", { FunctionName: ref("Link"), Action: "lambda:InvokeFunction",
      Principal: "alexa-connectedhome.amazon.com", EventSourceToken: ref("SkillId") }),
    ApiPermission: resource("Lambda::Permission", { FunctionName: ref("Link"), Action: "lambda:InvokeFunction",
      Principal: "apigateway.amazonaws.com", SourceArn: sub("arn:aws:execute-api:${AWS::Region}:${AWS::AccountId}:${Api}/*/*/oauth/*") }),
    HomePermission: resource("Lambda::Permission", { FunctionName: ref("Link"), Action: "lambda:InvokeFunction",
      Principal: "apigateway.amazonaws.com", SourceArn: sub("arn:aws:execute-api:${AWS::Region}:${AWS::AccountId}:${Api}/*/GET/") }),
    Integration: resource("ApiGatewayV2::Integration", { ApiId: ref("Api"), IntegrationType: "AWS_PROXY",
      IntegrationUri: attr("Link"), PayloadFormatVersion: "2.0", TimeoutInMillis: 14000 }),
    ...Object.fromEntries(["GET /oauth/authorize", "GET /oauth/callback", "POST /oauth/token", "POST /oauth/revoke",
      "POST /oauth/callback", "GET /"]
      .map((RouteKey, i) => ["Route" + i, resource("ApiGatewayV2::Route", {
      ApiId: ref("Api"), RouteKey, Target: sub("integrations/${Integration}"),
    })])),
  },
  Outputs: { Origin: { Value: attr("Api", "ApiEndpoint") }, FunctionArn: { Value: attr("Link") },
    ClientSecretArn: { Value: ref("Secret") },
    CnameTarget: { Condition: "CustomDomain", Value: attr("Domain", "RegionalDomainName") } },
};
const body = JSON.stringify(template);
if (Buffer.byteLength(body) > 51200) throw new Error("CloudFormation inline template too large");
await mkdir(".local/deploy", { recursive: true });
await writeFile(".local/deploy/stack.json", body);
console.log("Development stack bytes:", Buffer.byteLength(body));
