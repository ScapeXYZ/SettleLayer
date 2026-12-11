import { mkdir, readFile, mkdtemp, rm } from "node:fs/promises";
import { dirname, resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";

const root = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(root, "..");
const base = process.env.BASE_URL || "http://127.0.0.1:3000";
const chrome = process.env.CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const axePath = resolve(appRoot, "node_modules/axe-core/axe.min.js");
const axeSource = await readFile(axePath, "utf8");
const review = process.env.REVIEW_DIR ? resolve(appRoot, process.env.REVIEW_DIR) : resolve(appRoot, "review");
await mkdir(review, { recursive: true });
const profile = await mkdtemp(join(tmpdir(), "settlelayer-browser-"));
const browser = await puppeteer.launch({ executablePath: chrome, userDataDir: profile, dumpio: true, headless: true, args: ["--no-first-run", "--no-default-browser-check"] });
const routes = ["/", "/execution", "/verification", "/app", "/app/vault", "/app/permissions", "/sessions", "/app/ai", "/activity"];
const widths = [360, 390, 768, 1280, 1440, 1920];
const errors = [];

try {
  for (const route of routes) {
    const page = await browser.newPage();
    page.setDefaultNavigationTimeout(10000);
    page.setDefaultTimeout(10000);
    page.on("pageerror", (error) => errors.push(`${route}: ${error.message}`));
    page.on("console", (message) => { if (message.type() === "error") errors.push(`${route}: ${message.text()}`); });
    page.on("requestfailed", (request) => console.error(`REQUEST FAILED ${route} ${request.url()} ${request.failure()?.errorText}`));
    for (const width of widths) {
      console.log(`CHECK ${route} at ${width}`);
      await page.setViewport({ width, height: 800, deviceScaleFactor: 1 });
      await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
      const response = await page.goto(new URL(route, base), { waitUntil: "load", timeout: 10000 });
      if (!response?.ok() && response?.status() !== 304) throw new Error(`${route} at ${width}: HTTP ${response?.status()}`);
      await page.waitForSelector("#main h1", { timeout: 10000 });
      await page.evaluate(() => document.fonts.ready);
      await page.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue("--font-inter").trim().length > 0);
      if (route === "/" && width === 1280) {
        const fontResult = await page.evaluate(() => {
          const inter = getComputedStyle(document.documentElement).getPropertyValue("--font-inter").split(",")[0].trim().replace(/^['"]|['"]$/g, "");
          const manrope = getComputedStyle(document.documentElement).getPropertyValue("--font-manrope").split(",")[0].trim().replace(/^['"]|['"]$/g, "");
          const body = getComputedStyle(document.body).fontFamily;
          const heading = getComputedStyle(document.querySelector("h1")).fontFamily;
          return { body, heading, inter, manrope, interLoaded: document.fonts.check(`400 16px "${inter}"`), manropeLoaded: document.fonts.check(`600 16px "${manrope}"`) };
        });
        if (!fontResult.interLoaded || !fontResult.manropeLoaded || !fontResult.body.includes(fontResult.inter) || !fontResult.heading.includes(fontResult.manrope)) throw new Error(`self-hosted fonts not applied: ${JSON.stringify(fontResult)}`);
        console.log("PASS self-hosted fonts: Inter and Manrope loaded and applied");
      }
      const result = await page.evaluate(() => ({
        viewport: innerWidth,
        document: document.documentElement.scrollWidth,
        body: document.body.scrollWidth,
        bodyFontSize: Number.parseFloat(getComputedStyle(document.body).fontSize),
        headingFontSize: Number.parseFloat(getComputedStyle(document.querySelector("#main h1")).fontSize),
        reduced: matchMedia("(prefers-reduced-motion: reduce)").matches,
        offenders: [...document.querySelectorAll("body *")].filter((node) => { const rect = node.getBoundingClientRect(); return rect.right > innerWidth + 1 || rect.left < -1; }).slice(0, 8).map((node) => ({ tag: node.tagName, className: node.className, left: node.getBoundingClientRect().left, right: node.getBoundingClientRect().right, text: node.textContent?.trim().slice(0, 48) })),
      }));
      if (result.document > width || result.body > width) throw new Error(`${route} at ${width}: horizontal overflow ${JSON.stringify(result)}`);
      if (result.bodyFontSize < 14 || result.headingFontSize < 32) throw new Error(`${route} at ${width}: unreadable body or page heading size ${JSON.stringify(result)}`);
      if (!result.reduced) throw new Error(`${route} at ${width}: reduced-motion emulation did not apply`);
      if (width <= 390) {
        const undersized = await page.evaluate(() => [...document.querySelectorAll('a,button,summary,[role="button"]')].filter((node) => { const rect = node.getBoundingClientRect(); return rect.width > 0 && rect.height > 0 && (rect.width < 44 || rect.height < 44); }).map((node) => ({ tag: node.tagName, text: node.textContent?.trim().slice(0, 40), width: node.getBoundingClientRect().width, height: node.getBoundingClientRect().height })));
        if (undersized.length) throw new Error(`${route} at ${width}: touch targets below 44px ${JSON.stringify(undersized)}`);
        if (route === "/" && width === 390) console.log("PASS mobile touch targets: interactive elements are at least 44px");
        if (width === 390) {
          await page.$$eval("details", (items) => items.forEach((item) => { item.open = true; }));
          const expandedWidth = await page.evaluate(() => document.documentElement.scrollWidth);
          if (expandedWidth > width) throw new Error(`${route} at ${width}: expanded native disclosures cause horizontal scrolling (${expandedWidth}px)`);
          if (route === "/") console.log("PASS mobile disclosures: expanded technical content keeps the page within the viewport");
        }
      }
      if (width === 390 || width === 1280) {
        const name = route === "/" ? "overview" : route.slice(1).replaceAll("/", "-");
        await page.screenshot({ path: resolve(review, `${name}-${width}.png`), fullPage: true });
      }
      if (width === 1280) {
        if (route === "/execution") {
          const missingText = await page.$eval("#main", (main) => main.textContent ?? "");
          if (!missingText.includes("Failed") || !missingText.includes("No successful live AI report is recorded.") || !missingText.includes("No validated report recorded")) throw new Error("execution does not distinguish the failed AI attempt from the merchant settlement");
          console.log("PASS execution evidence: failed Attempt 1 remains distinct from the completed merchant settlement");
        }
        if (route === "/verification") {
          const verificationText = await page.$eval("#main", (main) => main.textContent ?? "");
          if (!verificationText.includes("Settlement-only performance") || !verificationText.includes("Security regression evidence") || !verificationText.includes("271,626") || !verificationText.includes("183,581") || !verificationText.includes("32.41%") || !verificationText.includes("unverified")) throw new Error("verification is missing benchmark or security evidence");
          const receiptData = await page.$$eval(".receipt-table-wrap tbody tr", (rows) => rows.map((row) => row.textContent ?? ""));
          if (receiptData.length !== 2 || !receiptData[0].includes("0.01") || !receiptData[1].includes("0.007")) throw new Error(`settlement receipt increments are incorrect: ${JSON.stringify(receiptData)}`);
          if (!(await page.$('footer a[href="https://github.com/ScapeXYZ/SettleLayer"]')) || !(await page.$$('a[href*="/tx/"]')).length) throw new Error("public repository or transaction evidence links are missing");
          console.log("PASS verification evidence: incremental receipts, performance, security and external evidence links are present");
          await page.evaluate(() => [...document.querySelectorAll("button")].find((button) => button.textContent?.includes("Try a recorded transaction"))?.click());
          await page.waitForFunction(() => {
            const panel = [...document.querySelectorAll(".panel")].find((item) => item.querySelector("h2")?.textContent?.includes("Verify a transaction"));
            return Boolean(panel?.querySelector(".callout h3"));
          }, { timeout: 20000 });
          const lookup = await page.$$eval(".panel", (panels) => panels.find((panel) => panel.querySelector("h2")?.textContent?.includes("Verify a transaction"))?.querySelector(".callout")?.textContent ?? "");
          if (!lookup.includes("Confirmed") || lookup.includes("Not a verified SettleLayer operation")) throw new Error(`recorded transaction lookup did not verify a supported live receipt: ${lookup.slice(0, 400)}`);
          console.log("PASS arbitrary transaction lookup: genuine recorded hash resolved to a confirmed supported protocol receipt");
        }
        await page.$$eval("details", (items) => items.forEach((item) => { item.open = true; }));
        await page.setBypassCSP(true);
        await page.addScriptTag({ content: axeSource });
        const axe = await page.evaluate(async () => {
          const result = await globalThis.axe.run(document);
          return result.violations.filter((item) => item.impact === "serious" || item.impact === "critical").map(({ id, impact, description, nodes }) => ({ id, impact, description, targets: nodes.map((node) => node.target) }));
        });
        if (axe.length) throw new Error(`${route}: serious/critical axe findings ${JSON.stringify(axe)}`);
        console.log(`PASS ${route}: axe serious=0 critical=0`);
      }
    }
    await page.close();
  }

  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800 });
  await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
  for (const route of routes) {
    await page.goto(new URL(route, base), { waitUntil: "domcontentloaded" });
    await page.waitForSelector(".skip");
    await page.keyboard.press("Tab");
    const focus = await page.evaluate(() => ({ tag: document.activeElement?.tagName, text: document.activeElement?.textContent?.trim().slice(0, 40), visible: document.activeElement?.matches(":focus-visible"), outline: getComputedStyle(document.activeElement).outlineStyle }));
    if (!focus.visible || focus.outline === "none") throw new Error(`${route}: keyboard focus is not visible: ${JSON.stringify(focus)}`);
    console.log(`PASS ${route}: keyboard focus is visible (${focus.text})`);
  }
  await page.goto(new URL("/execution", base), { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".skip");

  const cdp = await page.createCDPSession();
  await cdp.send("Emulation.setScriptExecutionDisabled", { value: true });
  await page.reload({ waitUntil: "domcontentloaded" });
  const staticContent = await page.$eval("#main h1", (heading) => heading.textContent);
  if (!staticContent) throw new Error("script-disabled page content is missing");
  await page.click(".meter-wrap > details > summary");
  const staticDisclosure = await page.$eval(".meter-wrap > details", (details) => ({ open: details.open, rows: details.querySelectorAll("tbody tr").length }));
  if (!staticDisclosure.open || staticDisclosure.rows !== 6) throw new Error(`script-disabled accessible call table failed: ${JSON.stringify(staticDisclosure)}`);
  const firstHash = await page.$(".hash details summary");
  await firstHash.click();
  const fullHashVisible = await firstHash.evaluate((summary) => summary.parentElement.querySelector(".hash-full")?.textContent?.length > 10);
  if (!fullHashVisible) throw new Error("script-disabled full hash disclosure failed");
  await cdp.send("Emulation.setScriptExecutionDisabled", { value: false });
  console.log("PASS scripting disabled: main heading is present in server-rendered HTML");
  const reducedMotion = await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches && getComputedStyle(document.documentElement).scrollBehavior === "auto" && !document.getAnimations().some((animation) => animation.playState === "running"));
  if (!reducedMotion) throw new Error("reduced motion does not suppress animations");
  console.log("PASS reduced motion: page is static while reduced motion is emulated");
  console.log("PASS viewport sweep: no horizontal overflow at 360, 390, 768, 1280, 1440, 1920");
  await page.close();

  const walletPage = await browser.newPage();
  walletPage.on("pageerror", (error) => errors.push(`mock wallet: ${error.message}`));
  await walletPage.evaluateOnNewDocument(() => {
    const accounts = ["0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"];
    const listeners = new Map();
    let index = 0, connected = false, chainId = "0x1", requestCount = 0;
    window.__walletRequests = [];
    Object.defineProperty(window, "ethereum", { configurable: true, value: {
      request: async ({ method, params }) => {
        window.__walletRequests.push(method);
        if (method === "eth_accounts") return connected ? [accounts[index]] : [];
        if (method === "eth_requestAccounts") { connected = true; if (requestCount++ > 0) index = 1; return [accounts[index]]; }
        if (method === "eth_chainId") return chainId;
        if (method === "wallet_switchEthereumChain") { chainId = params[0].chainId; for (const fn of listeners.get("chainChanged") ?? []) fn(chainId); return null; }
        if (method === "wallet_addEthereumChain") { chainId = params[0].chainId; for (const fn of listeners.get("chainChanged") ?? []) fn(chainId); return null; }
        throw Object.assign(new Error(`Unexpected mock wallet method ${method}`), { code: 4200 });
      },
      on: (event, fn) => { const list = listeners.get(event) ?? []; list.push(fn); listeners.set(event, list); },
      removeListener: (event, fn) => listeners.set(event, (listeners.get(event) ?? []).filter((item) => item !== fn)),
    } });
  });
  await walletPage.goto(new URL("/app", base), { waitUntil: "load" });
  await walletPage.waitForFunction(() => window.__walletRequests?.includes("eth_chainId"), { timeout: 8000 });
  const clickButtonText = async (label) => {
    const clicked = await walletPage.evaluate((text) => { const button = [...document.querySelectorAll("button")].find((node) => node.textContent?.trim() === text); if (!button) return false; button.click(); return true; }, label);
    if (!clicked) throw new Error(`mock wallet acceptance could not find button: ${label}`);
  };
  await clickButtonText("Connect wallet");
  await walletPage.waitForFunction(() => document.querySelector('[aria-label^="Connected wallet"]')?.getAttribute("aria-label")?.toLowerCase().includes("0xaaaa"));
  if (!(await walletPage.$eval("header.masthead", (node) => node.textContent ?? "")).includes("Wrong network")) throw new Error("mock wallet wrong-network state was not shown");
  await clickButtonText("Switch network");
  await walletPage.waitForFunction(() => document.querySelector("header.masthead")?.textContent?.includes("Aevum Testnet"));
  await walletPage.click('[aria-label^="Connected wallet"]');
  await clickButtonText("Change account");
  await walletPage.waitForFunction(() => document.querySelector('[aria-label^="Connected wallet"]')?.getAttribute("aria-label")?.toLowerCase().includes("0xbbbb"));
  await clickButtonText("Disconnect");
  await walletPage.waitForFunction(() => [...document.querySelectorAll("button")].some((node) => node.textContent?.trim() === "Connect wallet"));
  console.log("PASS mocked EIP-1193 wallet: connect, wrong-network detection, chain switch, account switch, disconnect (not live-wallet acceptance)");
  await walletPage.close();
} finally {
  await browser.close();
  await rm(profile, { recursive: true, force: true });
}

if (errors.length) throw new Error(`browser console/page errors: ${JSON.stringify(errors)}`);
console.log("PASS browser console: no errors");
console.log(`Screenshots saved under ${review}`);
