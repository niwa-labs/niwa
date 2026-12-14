# `@niwa-labs/opencode-plugin`

Native OpenCode TUI and GUI integration for Niwa.

## OpenCode TUI (`./tui`)

- Opens a single `@niwa-labs/client/lite` Unix socket connection per TUI instance (respecting explicit token grants and degrading cleanly to copyable `niwa open` + text MCP when remote or offline).
- Populates `prompt.footer.status`, `sidebar.content`, and the `/niwa` route.
- Deduplicates urgent notifications per `decisionKey` on transitions into `urgent`.
- Aborts in-flight requests on session switch and closes sockets, timers, and slots cleanly on unload.

## OpenCode GUI (`./gui`)

- Primary embedded surface: standard MCP Apps (`niwa mcp --profile gui`, rendering the strictly read-only `niwa_open` visual card when `mcp_apps` is enabled).
- Optional companion GUI plugin: registers **"Save Niwa link"** (strictly validating `niwa://...` targets) and a side `Panel.render` listing explicitly saved links — zero fake live counters, zero cookie-bearing web iframes, zero custom server HTTP routes.
