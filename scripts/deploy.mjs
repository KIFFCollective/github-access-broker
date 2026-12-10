// Deploy app/ to the Executor app named in executor.json, after the local checks pass and the
// framework pin matches the host. Usage: pnpm run deploy
// (sign in first with `executor apps login --host <host>`)
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { readExecutorConfig } from "./config.mjs";

const config = readExecutorConfig();
const options = { shell: process.platform === "win32" };
const run = (command, args) => execFileSync(command, args, { ...options, stdio: "inherit" });

const pinned = JSON.parse(readFileSync(new URL("../app/package.json", import.meta.url), "utf8"))
  .dependencies.apps;
const hosted = JSON.parse(
  execFileSync("executor", ["apps", "framework", "--host", config.host], {
    ...options,
    encoding: "utf8",
  }),
).version;
if (pinned !== hosted) {
  console.error(
    `app/package.json pins apps@${pinned} but the host runs apps@${hosted}. Update the pin in package.json and app/package.json, run pnpm install, and try again.`,
  );
  process.exit(1);
}

run("pnpm", ["run", "check"]);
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
