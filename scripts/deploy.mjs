// Deploy app/ to the Executor app named in executor.json, after the local checks pass.
// Usage: pnpm run deploy   (sign in first with `executor apps login --host <host>`)
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const config = JSON.parse(readFileSync(new URL("../executor.json", import.meta.url), "utf8"));
const run = (command, args) =>
  execFileSync(command, args, { stdio: "inherit", shell: process.platform === "win32" });

run("pnpm", ["run", "check"]);
run("pnpm", ["run", "test"]);
run("executor", [
  "apps",
  "deploy",
  "--host",
  config.host,
  "--app",
  config.appId,
  "--files",
  "./app",
]);
