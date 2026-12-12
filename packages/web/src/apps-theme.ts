/**
 * apps-theme.ts — Cockpit theme CSS tokens and minimal base defaults served at `/a/_/niwa.css`.
 *
 * Mirrors the light/dark design tokens of `@niwa-labs/ui-kit/src/theme.css` and Cockpit's dark desk
 * palette in pure browser-ready CSS (without Tailwind v4 build directives) so static HTML and TSX
 * apps automatically inherit Cockpit's light/dark theme via `[data-theme]` or `.dark`.
 */

export const NIWA_THEME_CSS = `/* Niwa Apps — Cockpit Theme Tokens & Base Defaults */

:root {
  color-scheme: light;
  --font-sans: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  --font-mono: ui-monospace, "SF Mono", Menlo, Monaco, Consolas, monospace;

  --radius: 0.625rem;
  --radius-sm: calc(var(--radius) - 4px);
  --radius-md: calc(var(--radius) - 2px);
  --radius-lg: var(--radius);
  --radius-xl: calc(var(--radius) + 4px);

  --background: oklch(1 0 0);
  --foreground: oklch(0.145 0 0);
  --card: oklch(1 0 0);
  --card-foreground: oklch(0.145 0 0);
  --popover: oklch(1 0 0);
  --popover-foreground: oklch(0.145 0 0);
  --primary: oklch(0.205 0 0);
  --primary-foreground: oklch(0.985 0 0);
  --secondary: oklch(0.97 0 0);
  --secondary-foreground: oklch(0.205 0 0);
  --muted: oklch(0.97 0 0);
  --muted-foreground: oklch(0.556 0 0);
  --accent: oklch(0.97 0 0);
  --accent-foreground: oklch(0.205 0 0);
  --destructive: oklch(0.577 0.245 27.325);
  --border: oklch(0.922 0 0);
  --input: oklch(0.922 0 0);
  --ring: oklch(0.708 0 0);

  /* States of runs, steps, sessions and requests. */
  --state-running: oklch(0.62 0.17 250);
  --state-waiting: oklch(0.75 0.16 75);
  --state-done: oklch(0.63 0.15 150);
  --state-failed: oklch(0.577 0.245 27.325);
  --state-idle: oklch(0.708 0 0);
  --workflow-trace: color-mix(in oklch, var(--foreground) 22%, transparent);
  --workflow-trace-strong: color-mix(in oklch, var(--foreground) 50%, transparent);
}

:root.dark,
:root[data-theme="dark"],
.dark {
  color-scheme: dark;
  --background: #1a1e27;
  --foreground: #e9eff8;
  --card: #222833;
  --card-foreground: #e9eff8;
  --popover: #222833;
  --popover-foreground: #e9eff8;
  --primary: #a4d6fa;
  --primary-foreground: #101923;
  --secondary: #2a3241;
  --secondary-foreground: #dce5f2;
  --muted: #252e3c;
  --muted-foreground: #a6b4c8;
  --accent: #293546;
  --accent-foreground: #c5e7ff;
  --destructive: #fa9b9f;
  --border: #3a4659;
  --input: #415169;
  --ring: #79c9ff;

  --state-running: #79c9ff;
  --state-waiting: #c3b4ed;
  --state-done: #79dcb5;
  --state-failed: #fa9b9f;
  --state-idle: #7c8aa0;
  --workflow-trace: rgba(233, 239, 248, 0.22);
  --workflow-trace-strong: rgba(233, 239, 248, 0.54);
}

@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]):not(.light) {
    color-scheme: dark;
    --background: #1a1e27;
    --foreground: #e9eff8;
    --card: #222833;
    --card-foreground: #e9eff8;
    --popover: #222833;
    --popover-foreground: #e9eff8;
    --primary: #a4d6fa;
    --primary-foreground: #101923;
    --secondary: #2a3241;
    --secondary-foreground: #dce5f2;
    --muted: #252e3c;
    --muted-foreground: #a6b4c8;
    --accent: #293546;
    --accent-foreground: #c5e7ff;
    --destructive: #fa9b9f;
    --border: #3a4659;
    --input: #415169;
    --ring: #79c9ff;

    --state-running: #79c9ff;
    --state-waiting: #c3b4ed;
    --state-done: #79dcb5;
    --state-failed: #fa9b9f;
    --state-idle: #7c8aa0;
    --workflow-trace: rgba(233, 239, 248, 0.22);
    --workflow-trace-strong: rgba(233, 239, 248, 0.54);
  }
}

*,
*::before,
*::after {
  box-sizing: border-box;
  border-color: var(--border);
}

html,
body {
  margin: 0;
  min-height: 100%;
  background: var(--background);
  color: var(--foreground);
  font-family: var(--font-sans);
  font-size: 15px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}

a {
  color: var(--primary);
  text-decoration: none;
}

a:hover {
  text-decoration: underline;
}

button,
input,
select,
textarea {
  font: inherit;
  color: inherit;
}

button {
  cursor: pointer;
  background: var(--secondary);
  color: var(--secondary-foreground);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 0.4rem 0.75rem;
}

button:hover:not(:disabled) {
  background: var(--accent);
  color: var(--accent-foreground);
}

button:disabled {
  cursor: default;
  opacity: 0.6;
}

input:not([type="checkbox"]):not([type="radio"]):not([type="range"]),
select,
textarea {
  background: var(--card);
  color: var(--foreground);
  border: 1px solid var(--input);
  border-radius: var(--radius-sm);
  padding: 0.4rem 0.65rem;
}

:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: 2px;
}

code,
pre,
kbd,
samp {
  font-family: var(--font-mono);
}

pre {
  background: var(--muted);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 0.75rem 1rem;
  overflow: auto;
}

table {
  width: 100%;
  border-collapse: collapse;
}

th,
td {
  text-align: left;
  padding: 0.5rem 0.65rem;
  border-bottom: 1px solid var(--border);
}

hr {
  border: 0;
  border-top: 1px solid var(--border);
}
`;
