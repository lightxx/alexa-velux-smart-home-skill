import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, access, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { DynamoDBClient, ListTablesCommand } from "@aws-sdk/client-dynamodb";

const cwd = ".local/dynamodb";
const archive = "dynamodb_local_latest.tar.gz";
const checksum = "7a94eb65f81aee270738751a4e5e3e6a7ad02a5d25194f55b83e08ec2ba6342b";
await mkdir(cwd, { recursive: true });
try {
  await access(cwd + "/" + archive);
} catch {
  execFileSync("curl", ["-q", "-fsSL", "--max-time", "180", "-o", archive,
    "https://d1ni2b6xgvw0s0.cloudfront.net/v2.x/" + archive], { cwd });
}
if (createHash("sha256").update(await readFile(cwd + "/" + archive)).digest("hex") !== checksum)
  throw new Error("DynamoDB Local download changed. Verify AWS's published checksum before updating.");
execFileSync("tar", ["-xzf", archive], { cwd });
const server = createServer().listen(0, "127.0.0.1");
await once(server, "listening");
const port = server.address().port;
server.close();
await once(server, "close");
const endpoint = "http://127.0.0.1:" + port;
const db = spawn("java", ["-Djava.library.path=./DynamoDBLocal_lib", "--enable-native-access=ALL-UNNAMED",
  "-jar", "DynamoDBLocal.jar", "-disableTelemetry", "-inMemory", "-sharedDb", "-port", String(port)],
  { cwd, stdio: "inherit" });
const client = new DynamoDBClient({ endpoint, region: "eu-west-1", maxAttempts: 1,
  credentials: { accessKeyId: "local", secretAccessKey: "local" } });
try {
  for (let i = 0; ; i++) {
    try { await client.send(new ListTablesCommand({})); break; }
    catch (error) {
      if (i > 100 || db.exitCode !== null) throw error;
      await sleep(250);
    }
  }
  const files = (await readdir("dist/test")).filter(f => f.endsWith(".test.js")).map(f => "dist/test/" + f);
  const tests = spawn(process.execPath, ["--test", ...files], {
    stdio: "inherit", env: { ...process.env, DYNAMO_TEST_ENDPOINT: endpoint },
  });
  const [status] = await once(tests, "exit");
  process.exitCode = status ?? 1;
} finally {
  client.destroy();
  db.kill();
}
