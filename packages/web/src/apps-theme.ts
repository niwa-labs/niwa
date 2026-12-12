/** Browser-ready counterpart of ui-kit tokens.css for /a/_/niwa.css. */
const dark = `
  color-scheme: dark;
  --brand-top: #93d2ff;
  --brand: #68c0ff;
  --brand-deep: #3daeff;
  --cyan: #1ccdd2;
  --button-fill: linear-gradient(175deg, #93d2ff, #50b6ff);
  --elevation: inset 0 1px #ffffff04, 0 4px 14px #02071329;
  --background: #090f1d;
  --foreground: #edf5ff;
  --card: #111d31;
  --card-foreground: #edf5ff;
  --popover: #1a2a44;
  --popover-foreground: #edf5ff;
  --sidebar: #0d1729;
  --primary: #68c0ff;
  --primary-foreground: #051b35;
  --secondary: #20334e;
  --secondary-foreground: #d4e5ff;
  --muted: #172640;
  --muted-foreground: #9caec9;
  --accent: #17375c;
  --accent-foreground: #a5daff;
  --destructive: #ff5e6c;
  --border: #253751;
  --input: #385370;
  --ring: #68c0ff;
  --state-running: #68c0ff;
  --state-waiting: #ffc340;
  --state-decision: #ffaa69;
  --state-done: #28c567;
  --state-failed: #ff5e6c;
  --state-idle: #9caec9;
`;

export const NIWA_THEME_CSS = `:root {
  color-scheme: light;
  --brand-top: #3daeff;
  --brand: #0094fc;
  --brand-deep: #1e66f5;
  --cyan: #008493;
  --button-fill: linear-gradient(175deg, #226af0, #1555cd);
  --elevation: 0 2px 4px #163c7710, 0 8px 24px #163c7706;
  --font-sans: "Golos Text Variable", "Golos Text", system-ui, sans-serif;
  --font-mono: "JetBrains Mono Variable", "JetBrains Mono", ui-monospace, Menlo, monospace;
  --radius: 0.75rem;
  --background: #f5f8fe;
  --foreground: #101e36;
  --card: #ffffff;
  --card-foreground: #101e36;
  --popover: #ffffff;
  --popover-foreground: #101e36;
  --sidebar: #edf3fd;
  --primary: #175ed3;
  --primary-foreground: #ffffff;
  --secondary: #e6effc;
  --secondary-foreground: #304666;
  --muted: #eff4fc;
  --muted-foreground: #536783;
  --accent: #dcecff;
  --accent-foreground: #144fae;
  --destructive: #c02c46;
  --border: #d8e3f3;
  --input: #aebfda;
  --ring: #1e66f5;
  --state-running: #006abe;
  --state-waiting: #8d5900;
  --state-decision: #b14412;
  --state-done: #087842;
  --state-failed: #c02c46;
  --state-idle: #5d6e87;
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
