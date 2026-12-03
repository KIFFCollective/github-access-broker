// Reads executor.json, which names your Executor host and app. It is not committed: copy
// executor.example.json to executor.json and fill in your own values.
import { existsSync, readFileSync } from "node:fs";

export function readExecutorConfig() {
  const url = new URL("../executor.json", import.meta.url);
  if (!existsSync(url)) {
    console.error(
      "Missing executor.json. Copy executor.example.json to executor.json and set your Executor host, app ID and slug.",
    );
    process.exit(1);
  }
  return JSON.parse(readFileSync(url, "utf8"));
}
