import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const config = readFileSync(new URL("./wrangler.toml", import.meta.url), "utf8");
const worker = readFileSync(new URL("./worker.js", import.meta.url), "utf8");

const checks = [
  ["Worker entry point", /^main\s*=\s*"worker\.js"\s*$/m.test(config)],
  ["Durable Object binding", /name\s*=\s*"KABU_ROOM"/.test(config)],
  ["Durable Object class", /class_name\s*=\s*"KabuRoom"/.test(config)],
  ["Worker exports KabuRoom", /export class KabuRoom/.test(worker)],
  ["WebSocket route exists", /url\.pathname\.startsWith\("\/room\/"\)/.test(worker)],
  ["Root health endpoint exists", /url\.pathname\s*===\s*"\/"/.test(worker)],
  ["Initial room snapshot exists", /type:\s*"room_state"/.test(worker)]
];

const syntax = spawnSync(process.execPath, ["--check", "worker.js"], {
  cwd: new URL(".", import.meta.url),
  encoding: "utf8"
});
checks.push(["Worker JavaScript syntax", syntax.status === 0]);

for (const [name, passed] of checks) {
  console.log(`${passed ? "PASS" : "FAIL"}  ${name}`);
}
if (syntax.stdout) process.stdout.write(syntax.stdout);
if (syntax.stderr) process.stderr.write(syntax.stderr);

if (checks.some(([, passed]) => !passed)) process.exit(1);
console.log("\nKABU server verification passed. No deployment was performed.");
