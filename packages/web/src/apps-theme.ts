/** Browser-ready counterpart of ui-kit tokens.css for /a/_/niwa.css. */
const dark = `
  color-scheme: dark;
  --background: #0e1110;
  --foreground: #f1f3ed;
  --card: #161b19;
  --card-foreground: #f1f3ed;
  --popover: #1b221f;
  --popover-foreground: #f1f3ed;
  --sidebar: #121614;
  --primary: #68d7b1;
  --primary-foreground: #09271d;
  --secondary: #242d29;
  --secondary-foreground: #dce6df;
  --muted: #1d2421;
  --muted-foreground: #a0ada5;
  --accent: #203b31;
  --accent-foreground: #96e5c7;
  --destructive: #ff998d;
  --border: #2b342f;
  --input: #45554d;
  --ring: #68d7b1;
  --state-running: #82bfed;
  --state-waiting: #e4be75;
  --state-decision: #f5a67a;
  --state-done: #71d5ab;
  --state-failed: #ff998d;
  --state-idle: #a0ada5;
`;

export const NIWA_THEME_CSS = `:root {
  color-scheme: light;
  --font-sans: "Golos Text Variable", "Golos Text", system-ui, sans-serif;
  --font-mono: "JetBrains Mono Variable", "JetBrains Mono", ui-monospace, Menlo, monospace;
  --radius: 0.75rem;
  --background: #fbfaf7;
  --foreground: #191d1a;
  --card: #ffffff;
  --card-foreground: #191d1a;
  --popover: #ffffff;
  --popover-foreground: #191d1a;
  --sidebar: #f3f3ed;
  --primary: #416347;
  --primary-foreground: #ffffff;
  --secondary: #eeefe8;
  --secondary-foreground: #394137;
  --muted: #f2f2eb;
  --muted-foreground: #60675e;
  --accent: #dfeadc;
  --accent-foreground: #284f32;
  --destructive: #ab3832;
  --border: #dedfd6;
  --input: #b8bfb4;
  --ring: #42774f;
  --state-running: #296993;
  --state-waiting: #8a5708;
  --state-decision: #975027;
  --state-done: #28714f;
  --state-failed: #ab3832;
  --state-idle: #656f66;
  --workflow-trace: color-mix(in srgb, var(--foreground) 22%, transparent);
  --workflow-trace-strong: color-mix(in srgb, var(--foreground) 54%, transparent);
}

:root[data-theme="dark"], .dark {${dark}}

@media (prefers-color-scheme: dark) {
  :root:not([data-theme]):not(.light) {${dark}}
}

:root {
  --radius-sm: calc(var(--radius) - 4px);
  --radius-md: calc(var(--radius) - 2px);
  --radius-lg: var(--radius);
  --radius-xl: calc(var(--radius) + 4px);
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
  padding: 0.48rem 0.85rem;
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
  padding: 0.48rem 0.75rem;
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
  padding: 0.7rem 0.85rem;
  border-bottom: 1px solid var(--border);
}

th {
  color: var(--muted-foreground);
  font-size: 0.86em;
  font-weight: 550;
  background: var(--muted);
}

h1, h2, h3 {
  letter-spacing: -0.025em;
  line-height: 1.2;
  font-weight: 620;
}

hr {
  border: 0;
  border-top: 1px solid var(--border);
}
`;
