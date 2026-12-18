// A separate read-only integration keeps both production ZIPs identical to staging.
// It has no IAM access to accounts, secrets, device data or other functions.
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import Mustache from "mustache";
import en from "../release/en.json" with { type: "json" };
import de from "../release/de.json" with { type: "json" };
import fr from "../release/fr.json" with { type: "json" };
import es from "../release/es.json" with { type: "json" };
import it from "../release/it.json" with { type: "json" };
import nl from "../release/nl.json" with { type: "json" };

const template = await readFile("release/page.html", "utf8");
const out = ".local/production";
await mkdir(out, { recursive: true, mode: 0o700 });
const files = {};
const copy = { de, en, es, fr, it, nl };
const types = ["terms", "privacy"];
for (const [lang, text] of Object.entries(copy)) {
  for (const type of types) {
    const page = text[type];
    const html = Mustache.render(template, {
      lang, ...text, ...page,
      alternatives: Object.keys(copy).filter(code => code !== lang).map(code => ({
        code, name: copy[code].language, url: `/legal/${code}/${type}`,
      })),
      links: types.map(t => ({ label: text[t].title, href: `/legal/${lang}/${t}`, active: t === type })),
      blocks: page.sections.map(([heading, ...paragraphs]) => ({ heading, paragraphs })),
    });
    files[`/legal/${lang}/${type}`] = { lang, body: html };
    await writeFile(`${out}/${lang}-${type}.html`, html);
  }
}
for (const size of [108, 512]) {
  const bytes = await readFile(`release/icon-${size}.png`);
  if (bytes.readUInt32BE(16) !== size || bytes.readUInt32BE(20) !== size) throw Error("Wrong icon size");
  files[`/legal/icon-${size}.png`] = { body: bytes.toString("base64") };
}

function handler({ rawPath, requestContext }) {
  const file = files[rawPath];
  if (!file) return { statusCode: 404 };
  const headers = {
    "content-type": file.lang ? "text/html; charset=utf-8" : "image/png",
    ...(file.lang && { "content-language": file.lang }),
    "strict-transport-security": "max-age=31536000",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    "cache-control": "public, max-age=300",
  };
  return { statusCode: 200, headers, isBase64Encoded: !file.lang,
    body: requestContext.http.method === "HEAD" ? "" : file.body };
}
const encoded = gzipSync(JSON.stringify(files)).toString("base64");
const source = `const files=JSON.parse(require('node:zlib').gunzipSync(Buffer.from('${encoded}','base64')));
exports.handler=async ${handler.toString()};`;
const resource = (name, Properties) => ({ Type: "AWS::" + name, Properties });
const api = { Ref: "HttpApi" };
const arn = name => ({ "Fn::GetAtt": [name, "Arn"] });
const stack = {
  AWSTemplateFormatVersion: "2010-09-09",
  Parameters: { HttpApi: { Type: "String" } },
  Resources: {
    Role: resource("IAM::Role", {
      AssumeRolePolicyDocument: { Version: "2012-10-17", Statement: [
        { Effect: "Allow", Principal: { Service: "lambda.amazonaws.com" }, Action: "sts:AssumeRole" },
      ] },
    }),
    Pages: resource("Lambda::Function", {
      FunctionName: { Ref: "AWS::StackName" }, Role: arn("Role"), Handler: "index.handler",
      Runtime: "nodejs24.x", Timeout: 5, Code: { ZipFile: source },
    }),
    Assets: resource("ApiGatewayV2::Integration", {
      ApiId: api, IntegrationType: "AWS_PROXY", IntegrationUri: arn("Pages"), PayloadFormatVersion: "2.0",
    }),
    Permission: resource("Lambda::Permission", {
      FunctionName: { Ref: "Pages" }, Action: "lambda:InvokeFunction", Principal: "apigateway.amazonaws.com",
      SourceArn: { "Fn::Sub": "arn:aws:execute-api:${AWS::Region}:${AWS::AccountId}:${HttpApi}/*/*/legal/*" },
    }),
    ...Object.fromEntries(["GET", "HEAD"].map(method => [method + "Pages", resource("ApiGatewayV2::Route", {
      ApiId: api, RouteKey: method + " /legal/{proxy+}", Target: { "Fn::Sub": "integrations/${Assets}" },
    })])),
  },
};
const json = JSON.stringify(stack);
if (Buffer.byteLength(json) > 51200) throw Error("Template too large");
await writeFile(out + "/pages.json", json);
