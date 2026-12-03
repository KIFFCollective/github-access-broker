# Upstream issues

- **Executor: `undefined` in a tool result gives an opaque 502.** Any `undefined` in a tool's
  result, at any depth and with or without an output schema, fails the call with
  `ToolCallFailed` (HTTP 502) and no detail. For a mutation the write still commits, but the
  caller is told the outcome is unknown. Reproduced on a local Executor `2.0.0-beta.79` with
  `apps@0.0.1-beta.148`. Worked around with `app/services/json.ts`. Draft report:
  [upstream/executor-undefined-output-502.md](upstream/executor-undefined-output-502.md).
  Filed as https://github.com/UsefulSoftwareCo/executor/issues/2625. Related upstream: #2616, #2516, #2276.
