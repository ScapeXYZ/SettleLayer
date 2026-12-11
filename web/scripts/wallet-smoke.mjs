import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import puppeteer from "puppeteer-core";

const base = process.env.BASE_URL || "http://127.0.0.1:3144";
const executablePath = process.env.CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const profile = await mkdtemp(join(tmpdir(), "settlelayer-wallet-smoke-"));
const browser = await puppeteer.launch({ executablePath, userDataDir: profile, headless: true, args: ["--no-first-run", "--no-default-browser-check"] });
try {
  const page = await browser.newPage();
  await page.evaluateOnNewDocument(() => {
    const accounts = ["0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"];
    const listeners = new Map();
    let index = 0, connected = false, chainId = location.search.includes("already-correct") ? "0xabe5" : "0x1", requestCount = 0, switchCount = 0, addCount = 0;
    window.__walletRequests = [];
    window.__walletNetworkRequests = () => ({ switchCount, addCount, chainId });
    Object.defineProperty(window, "ethereum", { configurable: true, value: {
      request: async ({ method, params }) => {
        window.__walletRequests.push(method);
        if (method === "eth_accounts") return connected ? [accounts[index]] : [];
        if (method === "eth_requestAccounts") { connected = true; if (requestCount++ > 0) index = 1; return [accounts[index]]; }
        if (method === "eth_chainId") return chainId;
        if (method === "wallet_switchEthereumChain") { switchCount++; chainId = params[0].chainId; for (const fn of listeners.get("chainChanged") ?? []) fn(chainId); return null; }
        if (method === "wallet_addEthereumChain") { addCount++; chainId = params[0].chainId; for (const fn of listeners.get("chainChanged") ?? []) fn(chainId); return null; }
        throw Object.assign(new Error(`Unexpected mock wallet method ${method}`), { code: 4200 });
      },
      on: (event, fn) => { const list = listeners.get(event) ?? []; list.push(fn); listeners.set(event, list); },
      removeListener: (event, fn) => listeners.set(event, (listeners.get(event) ?? []).filter((item) => item !== fn)),
    } });
  });
  const click = async (label) => {
    const found = await page.evaluate((text) => { const button = [...document.querySelectorAll("button")].find((node) => node.textContent?.trim() === text); if (!button) return false; button.click(); return true; }, label);
    if (!found) throw new Error(`Could not find wallet control ${label}`);
  };
  await page.goto(new URL("/app", base), { waitUntil: "load" });
  await page.waitForFunction(() => window.__walletRequests?.includes("eth_chainId"), { timeout: 8000 });
  await click("Connect wallet");
  try { await page.waitForFunction(() => document.querySelector('[aria-label^="Connected wallet"]')?.getAttribute("aria-label")?.toLowerCase().includes("0xaaaa"), { timeout: 8000 }); }
  catch (error) { console.log("Wallet mock state:", await page.evaluate(() => ({ hasProvider: Boolean(window.ethereum), requests: window.__walletRequests, header: document.querySelector("header.masthead")?.textContent, buttons: [...document.querySelectorAll("button")].map((button) => button.textContent?.trim()), error: document.querySelector('[role="status"]')?.textContent }))); throw error; }
  if (!(await page.$eval("header.masthead", (node) => node.textContent ?? "")).includes("Wrong network")) throw new Error("Wrong-network state was not shown.");
  await click("Switch network");
  await new Promise((resolve) => setTimeout(resolve, 500));
  const switched = await page.$eval("header.masthead", (node) => node.textContent ?? "");
  if (!switched.includes("Aevum Testnet")) throw new Error(`Network switch did not update shared wallet state: ${switched}; provider chain ${await page.evaluate(() => window.ethereum.request({ method: "eth_chainId" }))}`);
  await page.click('[aria-label^="Connected wallet"]');
  await click("Change account");
  await page.waitForFunction(() => document.querySelector('[aria-label^="Connected wallet"]')?.getAttribute("aria-label")?.toLowerCase().includes("0xbbbb"));
  await click("Disconnect");
  await page.waitForFunction(() => [...document.querySelectorAll("button")].some((node) => node.textContent?.trim() === "Connect wallet"));
  const switchedState = await page.evaluate(() => window.__walletNetworkRequests());
  if (switchedState.chainId !== "0xabe5" || switchedState.switchCount !== 1 || switchedState.addCount !== 0) throw new Error(`Wrong-network correction requested an unexpected chain: ${JSON.stringify(switchedState)}`);
  await page.goto(new URL("/app?already-correct", base), { waitUntil: "load" });
  await page.waitForFunction(() => window.__walletRequests?.includes("eth_chainId"), { timeout: 8000 });
  await click("Connect wallet");
  await page.waitForFunction(() => document.querySelector("header.masthead")?.textContent?.includes("Aevum Testnet"));
  const alreadyCorrect = await page.evaluate(() => window.__walletNetworkRequests());
  if (alreadyCorrect.switchCount !== 0 || alreadyCorrect.addCount !== 0) throw new Error(`Already-correct provider was prompted to switch: ${JSON.stringify(alreadyCorrect)}`);
  console.log("PASS mocked EIP-1193 connect, wrong-network detection, exact 0xabe5 switch target, already-correct no-op, account change, and disconnect. Not live-wallet acceptance.");
} finally {
  await browser.close();
  await rm(profile, { recursive: true, force: true });
}
