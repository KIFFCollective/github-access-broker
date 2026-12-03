# Draft issue for UsefulSoftwareCo/executor

**Title:** [bug] Apps: a tool result that contains `undefined` fails with an opaque 502, even when the handler succeeded

---

### Summary

If an app's tool handler returns a value that contains `undefined` anywhere, the call fails with
`ToolCallFailed` (HTTP 502) and the message "Tool execution failed. No further failure detail is
available." The handler has already finished successfully by then. For a mutation, Executor
also says the outcome is unknown and tells the agent not to repeat the call, even though the
write committed.

This is easy to hit. A handler that builds its result from optional values, such as
`{ owner: row.owner ?? undefined }` or a spread of an object with optional properties, produces
`undefined` keys. Ordinary JavaScript and `JSON.stringify` drop those keys silently, so authors
do not expect them to matter.

### Executor version

`executor@2.0.0-beta.79` with `apps@0.0.1-beta.148`. Seen first on a self-hosted server, then
reproduced on a local background Executor (`executor service start`) on Windows 11 with Node 26.

### What happens

| Tool returns                                                    | Output schema                                         | Result                                                                                         |
| --------------------------------------------------------------- | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `{ id: "a" }`                                                   | `object({ id: string(), note: string().optional() })` | OK                                                                                             |
| `{ id: "a", note: undefined }`                                  | same                                                  | 502 `ToolCallFailed`, retryable                                                                |
| `{ id: "a", note: undefined }`                                  | none                                                  | 502 `ToolCallFailed`, retryable                                                                |
| `{ id: "a", note: null }`                                       | none                                                  | OK, returns `{"id":"a","note":null}`                                                           |
| `{ data: { list: [{ a: 1, b: undefined }] } }`                  | `object({ data: json() })`                            | 502 `ToolCallFailed`, retryable                                                                |
| mutation: inserts a row, returns `{ id: "a", note: undefined }` | `object({ id: string(), note: string().optional() })` | 502 `ToolCallFailed`, not retryable, "could not confirm its outcome". **The row was written.** |

Every failing call has the same response:

```json
{
  "code": "ToolCallFailed",
  "status": 502,
  "message": "Tool execution failed. No further failure detail is available.",
  "phase": "call"
}
```

The local server's telemetry (`diagnostics/collector/telemetry.sqlite`) has no more detail. The
`sdk.tools.call` span records only `exception.message: "The tool failed without further detail"`.

### What you expected

Any of these would be fine:

1. Treat an `undefined` property as absent, as `JSON.stringify` does. For a field declared
   `.optional()`, that is also what the schema says.
2. Or reject the result with a clear author-facing error, for example "Tool output is not JSON:
   `output.note` is undefined", reported as an app output error rather than an unknown outcome.

In either case, a handler that returned normally should not be reported to the agent as a
possible partial write.

### Why it matters

- **Hard to diagnose.** The message, the recovery text and the server telemetry all say there is
  no detail. Nothing points at the result's shape. We found the cause by comparing results that succeeded with results that failed.
- **Wrong advice for mutations.** The agent is told the call may have changed data and must not
  be repeated. In our case `upsert_agent_identity` had saved the row. The agent reported a
  failure to the user for a change that had happened.
- **Optional output fields invite it.** `string().optional()` in an output schema reads as "may be
  undefined", and returning `undefined` for it passes TypeScript.

### Steps to reproduce

`app/package.json`:

```json
{
  "name": "undef502",
  "private": true,
  "type": "module",
  "dependencies": { "apps": "0.0.1-beta.148" }
}
```

`app/migrations/0001_writes.sql`:

```sql
CREATE TABLE writes (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL);
```

`app/index.ts`:

```ts
import {
  defineApp,
  json,
  mutation,
  number,
  object,
  query,
  router,
  string,
  type MutationContext,
  type QueryContext,
} from "apps";

const output = object({ id: string(), note: string().optional() });

export default defineApp({}, async () => ({
  tools: router({
    omitted: query({ input: object({}), output }, async () => ({ id: "a" })),
    undefinedValue: query({ input: object({}), output }, async () => ({
      id: "a",
      note: undefined,
    })),
    noSchema: query({ input: object({}) }, async () => ({ id: "a", note: undefined })),
    noSchemaNull: query({ input: object({}) }, async () => ({ id: "a", note: null })),
    nestedJson: query({ input: object({}), output: object({ data: json() }) }, async () => ({
      data: { list: [{ a: 1, b: undefined }] },
    })),
    writeThenUndefined: mutation(
      { input: object({}), output },
      async ({ sql }: MutationContext<{}>) => {
        sql.exec("INSERT INTO writes (at) VALUES (?)", Date.now());
        return { id: "a", note: undefined };
      },
    ),
    countWrites: query(
      { input: object({}), output: object({ count: number() }) },
      async ({ sql }: QueryContext<{}>) => ({
        count: sql.exec<{ c: number }>("SELECT count(*) AS c FROM writes").one().c,
      }),
    ),
  }),
}));
```

Create and deploy it on a local Executor, then call each tool:

```sh
executor apps create --name Undef502 --files ./app      # note the app id
executor apps deploy --app <id> --files ./app
for t in omitted undefinedValue noSchema noSchemaNull nestedJson countWrites writeThenUndefined countWrites; do
  executor call "tools.undef502.$t" --input '{}'
done
```

Observed: `omitted` and `noSchemaNull` succeed. `undefinedValue`, `noSchema` and `nestedJson`
fail with 502. `countWrites` returns `0`, `writeThenUndefined` fails with 502 and "could not
confirm its outcome", then `countWrites` returns `1`.

### Notes on the cause

We have not traced this in the source. What the table shows:

- It is not output schema validation. The tool with no output schema fails the same way, and
  `null` passes where there is no schema.
- It is specific to `undefined`, at any depth, including inside `json()`.

So it looks like the result is checked or encoded as JSON somewhere between the app runtime and
the host, `undefined` is rejected there, and the reason is lost before it reaches the
`ToolCallFailed` response.

### Related issues

- #2616 (Apps publishes optional strings as nullable and rejects null calls). The same boundary
  on the input side: Effect's JSON codec and the native decoder disagree about how `undefined`
  and `null` represent an absent optional field.
- #2516 (an author error for rejected tool calls). That issue also describes how an app-side
  failure in a mutation turns into the "do not repeat, outcome unknown" recovery. Here the
  handler did not even fail.
- #2276 (closed). An earlier case of an app failure reaching the caller with no message. The
  maintainer's closing comment mentions that the broader "app failures arrive as a bare 502"
  problem is tracked separately; this may belong there.

### Workaround

Strip `undefined` from every result before returning it. We do it with a small recursive helper
and a unit test that fails if any tool output still contains `undefined`:
[`app/services/json.ts`](https://github.com/KIFFCollective/github-access-broker/blob/main/app/services/json.ts).
