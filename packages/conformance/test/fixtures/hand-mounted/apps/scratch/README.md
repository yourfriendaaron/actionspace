# scratch

A scratch app for `no-hand-mounted-surface` and `checkUnauthenticatedRoutes`.

## Non-capability paths

| Path | Auth | Purpose |
| --- | --- | --- |
| `/mcp` | kernel JWT (`MCP-06`) | Transport for the generated agent surface. |
| `/hooks/billing` | signed payload | The billing vendor's webhook; the signature is verified before the body is read. |
