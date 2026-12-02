# Upstream issues

- Executor CLI `2.0.0-beta.79` `executor login` against the `2.0.0-beta.41` host ends with `HostUnreachable` on `GET /mcp/whoami`, but tool commands (`executor search`, `call`) still work afterwards. Likely a CLI/server version gap. Not reported yet.
