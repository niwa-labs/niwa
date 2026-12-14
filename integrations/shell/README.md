# Niwa Shell Snippets (`tmux`, `zsh`, `starship`)

All shell encoders sanitize control characters, Unicode bidi overrides, tmux `#(...)` directives, and shell substitutions before printing, and exit `0` with empty output when the Niwa host is offline or times out.

Install any snippet non-destructively inside fenced `# >>> niwa >>>` markers:

```sh
niwa integrate shell --shell tmux --install
niwa integrate shell --shell zsh --install
niwa integrate shell --shell starship --install
```

Interactive commands for any terminal:
- `niwa glance repo --here` — one-shot snapshot
- `niwa glance ops --watch` — live non-interactive stream
- `niwa tui repo --here --compact` — standalone interactive terminal workspace
