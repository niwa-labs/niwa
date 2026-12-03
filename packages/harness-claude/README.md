# @niwa-labs/harness-claude

The Claude harness kinds: `claude-code` (reading, control, insert) and `claude-sdk` (reading, control), both driving Claude Code directly through `@anthropic-ai/claude-agent-sdk` and sharing transcript reading and format parsing.

It is a zone I library: it needs no host. Its dependencies are `@niwa-labs/harness` (the common model), the contracts entry of `@niwa-labs/core`, and process launch from `@niwa-labs/sandbox`; `scripts/check-boundaries.ts` holds the boundary.
