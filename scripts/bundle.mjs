import { build } from "esbuild";
import { readFile } from "node:fs/promises";
import { brotliCompressSync } from "node:zlib";

// The private stack embeds the whole handler in a 51,200-byte CloudFormation
// template. Compress static assets at build time and unpack once on cold start.
const compressWebAssets = {
  name: "compress-web-assets",
  setup(builder) {
    builder.onLoad({ filter: /\.(css|html)$|[/\\]web[/\\]locales[/\\].+\.json$/ }, async ({ path }) => {
      const file = await readFile(path);
      const encoded = brotliCompressSync(file).toString("base64");
      if (encoded.length + 100 >= file.length) return;
      const source = `brotliDecompressSync(Buffer.from("${encoded}", "base64")).toString()`;
      return { contents: `import { brotliDecompressSync } from "node:zlib";
        export default ${path.endsWith(".json") ? `JSON.parse(${source})` : source};` };
    });
  },
};

export async function bundle(entry, { inline = false } = {}) {
  const result = await build({
    entryPoints: [entry], platform: "node", target: "node24", format: "cjs",
    loader: { ".html": "text", ".css": "text" }, plugins: inline ? [compressWebAssets] : [],
    bundle: true, minify: true, charset: "utf8", external: ["@aws-sdk/*"], write: false,
  });
  return result.outputFiles[0].text;
}
