/**
 * Make a tool result JSON-safe before it leaves the app.
 *
 * Executor fails a tool call with an opaque "ToolCallFailed (HTTP 502)" when the result contains
 * `undefined` at any depth, with or without an output schema, and reports a mutation's committed
 * write as an unknown outcome (seen on Executor 2.0.0-beta.79, apps 0.0.1-beta.148; see
 * docs/upstream/executor-undefined-output-502.md). Optional fields must be absent, not
 * undefined, so every public broker result passes through here.
 */
export function jsonSafe<T>(value: T): T {
  return strip(value) as T;
}

function strip(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(strip);
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) {
        out[key] = strip(item);
      }
    }
    return out;
  }
  return value;
}

/** True when `value` holds `undefined` anywhere. Used by tests to guard tool outputs. */
export function containsUndefined(value: unknown): boolean {
  if (value === undefined) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.some(containsUndefined);
  }
  if (value !== null && typeof value === "object") {
    return Object.values(value).some(containsUndefined);
  }
  return false;
}
