import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

const root = process.env.NEXT_DIST_DIR || ".next";
const patterns = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/i,
  /0x[\da-f]{130}/i,
  /sk-(?:proj-)?[A-Za-z0-9_-]{32,}/,
  /OPENAI_API_KEY|RELAYER_PRIVATE_KEY|merchant-signing-key/i,
  /AKIA[0-9A-Z]{16}/,
];
const hits = [];
async function walk(dir) {
  for (const item of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, item.name);
    if (item.isDirectory()) await walk(path);
    else if (!/\.nft\.json$|\.map$/.test(item.name)) {
      const data = await readFile(path);
      const source = data.toString("utf8");
      const pattern = patterns.find((candidate) => {
        const match = source.match(candidate);
        if (!match) return false;
        // EVM creation/runtime bytecode is also a long 0x hex string, not a signature.
        if (candidate === patterns[1] && /^0x608060/i.test(match[0])) return false;
        return true;
      });
      if (pattern) hits.push(`${path} (${pattern}: ${source.match(pattern)?.[0]?.slice(0, 24)})`);
    }
  }
}
await walk(root);
if (hits.length) throw new Error(`FAIL bundle secret scan: ${hits.join(", ")}`);
console.log("PASS bundle secret scan: no private-key, signature, or credential patterns found");
