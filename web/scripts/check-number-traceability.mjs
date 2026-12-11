import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const base = process.env.BASE_URL || "http://127.0.0.1:3000";
const evidencePath = resolve("src/generated/evidence.json");
const evidence = JSON.parse(await readFile(evidencePath, "utf8"));
const scalarValues = [];
function collect(value) {
  if (typeof value === "string" || typeof value === "number") scalarValues.push(String(value));
  else if (Array.isArray(value)) value.forEach(collect);
  else if (value && typeof value === "object") Object.values(value).forEach(collect);
}
collect(evidence);
const allowed = new Set(["3", ...scalarValues.flatMap((value) => value.match(/0x[\da-f]+|[\d,]+(?:\.\d+)?/gi) ?? [])]);
for (let i = 0; i < evidence.merchantRun.paidRequests.length; i++) allowed.add(String(i + 1));
allowed.add(evidence.merchantRun.settlements.reduce((sum, receipt) => sum + BigInt(receipt.gasUsed), 0n).toString());
const settlementGasTotal = evidence.merchantRun.settlements.reduce((sum, receipt) => sum + BigInt(receipt.gasUsed), 0n);
const directGasTotal = (evidence.directTransferBaseline ?? []).reduce((sum, receipt) => sum + BigInt(receipt.gasUsed), 0n);
const allowGrouped = (value) => allowed.add(new Intl.NumberFormat("en-US").format(value));
if (settlementGasTotal) allowGrouped(settlementGasTotal);
if (directGasTotal) allowGrouped(directGasTotal);
if (directGasTotal && directGasTotal >= settlementGasTotal) {
  const hundredths = (directGasTotal - settlementGasTotal) * 10000n / directGasTotal;
  allowed.add(`${hundredths / 100n}.${(hundredths % 100n).toString().padStart(2, "0")}`);
}
if (evidence.reportedLifecycleGas) allowGrouped(BigInt(evidence.reportedLifecycleGas));
const decimals = evidence.deployment.constructor.tokenDecimals;
function allowTokenAmount(raw) {
  const amount = BigInt(raw), base = 10n ** BigInt(decimals), whole = amount / base;
  const fraction = (amount % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  const grouped = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(whole);
  allowed.add(fraction ? `${grouped}.${fraction}` : grouped);
}
for (const raw of [evidence.merchantRun.session.maxAmount, evidence.merchantRun.session.highestAccepted, evidence.merchantRun.session.redeemed, evidence.merchantRun.session.unusedReservation]) allowTokenAmount(raw);
for (const request of evidence.merchantRun.paidRequests) { allowTokenAmount(request.price); allowTokenAmount(request.cumulativeAmount); }
for (const receipt of evidence.merchantRun.settlements) allowTokenAmount(receipt.cumulativeAmount);
for (const attempt of evidence.attemptsIndex?.attempts ?? []) {
  allowTokenAmount(attempt.budget);
  allowTokenAmount(attempt.spent);
  for (const call of attempt.calls) { allowTokenAmount(call.price); allowTokenAmount(call.cumulativeVoucher); }
}
if (evidence.attemptBudgetCheck) {
  for (const raw of [evidence.attemptBudgetCheck.runBudget, evidence.attemptBudgetCheck.acceptedSpend, evidence.attemptBudgetCheck.remainingRunBudget]) allowTokenAmount(raw);
}

for (const path of ["/", "/execution", "/verification"]) {
  const response = await fetch(new URL(path, base));
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  let html = await response.text();
  const live = html.match(/<section[^>]*data-live-read[^>]*>[\s\S]*?<\/section>/i)?.[0] ?? "";
  html = html.replace(live, " ");
  for (const attempt of evidence.attemptsIndex?.attempts ?? []) html = html.replaceAll(attempt.id, " ");
  if (evidence.postSubmissionAiExecution?.attemptId) html = html.replaceAll(evidence.postSubmissionAiExecution.attemptId, " ");
  html = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "").replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "").replace(/<[^>]+>/g, " ");
  const text = html.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/0x[\da-f]{4,64}(?:…[\da-f]{4,})?/gi, " ").replace(/(?<![\w])[\da-f]{6}…[\da-f]{4}(?![\w])/gi, " ").replace(/\b(?:0x)?[\da-f]{40,64}\b/gi, " ");
  const numbers = text.match(/0x[\da-f]+|(?<![a-z])(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?/gi) ?? [];
  const untraced = numbers.filter((value) => !allowed.has(value));
  if (untraced.length) { const contexts = [...new Set(untraced)].map((value) => { const index = text.indexOf(value); return `${value} near ${text.slice(Math.max(0, index - 40), index + value.length + 60)}`; }); throw new Error(`${path}: rendered numbers lack an artifact source: ${contexts.join(" | ")}`); }
  if (path === "/verification" && live && !/Live from Aevum/.test(live)) throw new Error("live region missing its source label");
  console.log(`PASS ${path}: rendered numeric text traces to recorded artifacts or the approved Task 3 label`);
}
