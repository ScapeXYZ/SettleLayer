import { readFile } from "node:fs/promises";

const css = await readFile(new URL("../src/app/globals.css", import.meta.url), "utf8");
const root = css.match(/:root\s*\{([^}]+)\}/)?.[1];
if (!root) throw new Error("FAIL contrast tokens: :root block missing");
const tokens = Object.fromEntries([...root.matchAll(/(--[\w-]+):\s*(#[\da-f]{6})/gi)].map(([, name, value]) => [name, value]));
const expectedPalette = new Map([['--midnight', '#101426'], ['--porcelain', '#F7F8FC'], ['--ink', '#171B2C'], ['--electric-indigo', '#6366F1'], ['--periwinkle', '#A5B4FC'], ['--deep-indigo', '#4F46E5']]);
for (const [name, value] of expectedPalette) if (tokens[name]?.toUpperCase() !== value) throw new Error(`FAIL approved palette ${name}: expected ${value}, received ${tokens[name] ?? 'missing'}`);
const pairs = [
  ["--ink", "--porcelain"], ["--muted", "--porcelain"], ["--deep-indigo", "--porcelain"],
  ["--porcelain", "--deep-indigo"], ["--porcelain", "--midnight"], ["--periwinkle", "--midnight"],
  ["--midnight", "--periwinkle"], ["--failed", "--porcelain"], ["--unverified", "--porcelain"],
];
function luminance(hex) {
  const rgb = hex.slice(1).match(/../g).map((part) => parseInt(part, 16) / 255).map((x) => x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);
  return .2126 * rgb[0] + .7152 * rgb[1] + .0722 * rgb[2];
}
function contrast(foreground, background) {
  const values = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return (values[0] + .05) / (values[1] + .05);
}
for (const [fg, bg] of pairs) {
  if (!tokens[fg] || !tokens[bg]) throw new Error(`FAIL contrast pair missing token: ${fg} on ${bg}`);
  const ratio = contrast(tokens[fg], tokens[bg]);
  if (ratio < 4.5) throw new Error(`FAIL contrast ${fg} on ${bg}: ${ratio.toFixed(2)}:1 (minimum 4.5:1)`);
  console.log(`PASS contrast ${fg} (${tokens[fg]}) on ${bg} (${tokens[bg]}): ${ratio.toFixed(2)}:1`);
}
