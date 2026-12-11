import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = new URL(".", import.meta.url);
const appRoot = resolve(fileURLToPath(new URL("..", scriptDir)));
const base = process.env.BASE_URL || "http://127.0.0.1:3178";
const evidence = JSON.parse(await readFile(resolve(appRoot, "src/generated/evidence.json"), "utf8"));
const settlementHash = evidence.merchantRun.settlements[0]?.transactionHash;
if (!settlementHash) throw new Error("No recorded settlement hash is available for the read-only RPC check.");

async function rpc(method, params = []) {
  const response = await fetch(`${base}/api/aevum/read`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return { status: response.status, body: await response.json() };
}

const chain = await rpc("eth_chainId");
if (chain.status !== 200 || chain.body.result !== "0xabe5") throw new Error(`Aevum chain ID check failed: ${JSON.stringify(chain)}`);
const code = await rpc("eth_getCode", ["0xE04Fc3639B0C0f4f30eA87237d82d9389BC6Be13", "latest"]);
if (code.status !== 200 || typeof code.body.result !== "string" || code.body.result === "0x") throw new Error(`Pinned vault bytecode read failed: ${JSON.stringify(code)}`);
const receipt = await rpc("eth_getTransactionReceipt", [settlementHash]);
if (receipt.status !== 200 || receipt.body.result?.transactionHash?.toLowerCase() !== settlementHash.toLowerCase()) throw new Error(`Recorded transaction receipt read failed: ${JSON.stringify(receipt)}`);
for (const method of ["eth_accounts", "eth_sendRawTransaction", "eth_getProof"]) {
  const rejected = await rpc(method, []);
  if (rejected.status !== 400) throw new Error(`Read relay unexpectedly accepted ${method}: ${JSON.stringify(rejected)}`);
}
const broadLogs = await rpc("eth_getLogs", [{ address: "0xE04Fc3639B0C0f4f30eA87237d82d9389BC6Be13", fromBlock: "0x1", toBlock: "0x3e9" }]);
if (broadLogs.status !== 400) throw new Error(`Read relay accepted an over-limit log range: ${JSON.stringify(broadLogs)}`);
console.log(`PASS read-only Aevum relay: chain ${chain.body.result}, pinned vault code, recorded receipt; signer/state-proof methods denied; oversized log window denied.`);
