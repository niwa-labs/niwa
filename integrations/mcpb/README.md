# Niwa Claude Desktop Bundle (`.mcpb`)

Generates and ships the local `.mcpb` manifest running `niwa mcp --profile gui` over stdio.

- `niwa_open` renders the static, strictly read-only visual brief card (`ui://niwa/brief/<buildHash>`) inline or fullscreen (when supported by Claude Desktop) with a link to open full interactive controls in local Cockpit.
- Generate a customized manifest with `niwa integrate mcpb --print` or `bun integrations/mcpb/generate.ts --out ./manifest.json`.
- Local socket access only; remote cloud Claude.ai sessions without local MCP transport cannot access the local Niwa host.

Keep `niwa.svg` beside the manifest when assembling the bundle. The generator with `--out` and the CLI installer write both files. When using `--print`, copy the icon from this directory.
