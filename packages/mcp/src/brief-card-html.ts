import { niwaSvg } from "@niwa-labs/surface/encoders";
import { createHash } from "node:crypto";

const TEMPLATE_HTML = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-src 'none'; connect-src 'none';">
<title>Niwa Brief</title>
<style>

:root{color-scheme:light dark;--paper:light-dark(#f5f8fe,#090f1d);--accent:light-dark(#175ed3,#68c0ff);--line:var(--color-border-primary,light-dark(#d8e3f3,#253751));--muted:var(--color-text-secondary,light-dark(#536783,#9caec9));--warn:light-dark(#974300,#ffbc78)}
:root[data-theme=dark]{color-scheme:dark}
:root[data-theme=light]{color-scheme:light}
*{box-sizing:border-box}
body{margin:0;padding:clamp(8px,2.4vw,20px);background:var(--color-background-secondary,var(--paper));color:var(--color-text-primary,light-dark(#101e36,#edf5ff));font:13px/1.5 "Golos Text",system-ui,sans-serif;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.brand{display:flex;align-items:center;gap:8px;max-width:780px;margin:0 auto 10px;font-weight:650;font-size:16px}
main{max-width:780px;margin:auto;display:grid;gap:12px}
.header,footer,.section-head,.facts{display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap}
h1,p{margin:0}
.title{font-size:18px;font-weight:625;letter-spacing:-.03em}
.meta,footer,small{color:var(--muted);font-size:12px}
.section{background:var(--color-background-primary,light-dark(#fff,#111d31));border:1px solid var(--line);border-radius:14px;overflow:hidden}
.section-head,.section>p,.item,.section>a{padding:10px 14px}
.section-head,.sev,.fact{font:600 11px/1.5 "JetBrains Mono",monospace}
.section-head{letter-spacing:.06em;text-transform:uppercase;color:var(--muted)}
.item{border-top:1px solid var(--line);display:grid;gap:6px}
.item.urgent,.item.act{box-shadow:inset 3px 0 currentColor;background:color-mix(in srgb,currentColor 5%,transparent)}
.urgent{color:var(--color-text-danger,light-dark(#b42842,#ff8298))}
.act,.banner,.full{color:var(--warn)}
.notice,.info,a{color:var(--color-text-info,var(--accent))}
.quiet{color:var(--muted)}
.sev,.fact,.banner{display:inline-block;background:color-mix(in srgb,currentColor 9%,transparent);border-radius:6px;padding:3px 7px}
.sev{margin-right:8px;letter-spacing:.04em}
.facts{justify-content:flex-start}
.fact{font-weight:500}
progress{width:62px;height:7px;vertical-align:middle;accent-color:currentColor;margin-left:6px}
a{display:inline-block;text-underline-offset:3px}
footer code{user-select:all;white-space:pre-wrap}
.cpm{display:grid;gap:6px;margin-block:3px;color:var(--color-text-primary,light-dark(#101e36,#edf5ff))}
.cpm-header,.activity{font:500 11.5px/1.65 "JetBrains Mono",monospace}
.cpm-header{padding:6px 9px;border-radius:7px;color:var(--accent);background:color-mix(in srgb,currentColor 8%,transparent)}
.cpm ul{display:grid;gap:5px;list-style:none;padding:0;margin:0}
.cpm li{border-inline-start:2px solid var(--line);padding-inline-start:10px}
.cpm .critical{border-color:var(--accent)}
.cpm li ul{margin-block-start:5px}
.cpm .star{color:var(--accent)}
.cpm .activity{display:block;color:var(--muted)}
.cpm progress{accent-color:var(--accent);margin-inline:6px}
.forecast{display:inline-flex;align-items:center;gap:6px;max-width:100%;margin:3px 6px 0 0;color:var(--muted);font:500 11.5px/1.6 "JetBrains Mono",monospace}
.forecast-track{width:60px;height:7px;flex-shrink:0;border-radius:6px;overflow:hidden;background:color-mix(in srgb,var(--accent) 12%,transparent)}
.forecast-track>span{display:block;height:100%;background:repeating-linear-gradient(120deg,var(--accent) 0 2px,transparent 2px 4px)}
.forecast-track>.held{max-width:calc(100% - 3px)}
.forecast.overrun{color:var(--warn);padding:2px 6px;background:color-mix(in srgb,currentColor 10%,transparent);border-radius:5px}
</style>
</head>
<body>
<header class="brand">${niwaSvg("mark", true)}Niwa</header>
<main id="root" class="shell" data-build="__BUILD_HASH__">
  <div class="section">
    <p class="meta">Ожидаем сводку… Если хост не отвечает, откройте niwa glance.</p>
  </div>
</main>
<script>
(() => {
  "use strict";
  const root = document.getElementById("root");
  let nextRpcId = 1;
  let generation = 0;
  let receivedPayload = false;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }


  function applyTheme(ctx) {
    if (!ctx) return;
    const html = document.documentElement;
    if (ctx.theme === "light" || ctx.theme === "dark") html.dataset.theme = ctx.theme;
    const vars = ctx.styles?.variables || {};
    for (const key of ["primary","secondary","info","danger"]) {
      for (const part of ["text","background","border"]) {
        const name = "--color-" + part + "-" + key;
        if (typeof vars[name] === "string" && CSS.supports("color",vars[name])) html.style.setProperty(name,vars[name]);
      }
    }
  }

  function link(parent, value, label) {
    if (typeof value !== "string") return;
    let url;
    try { url = new URL(value); } catch { return; }
    if (!["http:","https:"].includes(url.protocol) || url.username || url.password) return;
    const loopback = /^(?:niwa-[a-z0-9-]{1,32}[.])?localhost$/.test(url.hostname) || ["127.0.0.1","[::1]"].includes(url.hostname);
    if (!loopback || !/^[/](?:(?:inbox|work|apps)|a[/][a-zA-Z0-9._-]+[/](?:[a-zA-Z0-9:%_-]+[/])?)?$/.test(url.pathname)) return;
    for (const key of url.searchParams.keys()) if (!["target","view","mode","section","session","run","root","global","cwd"].includes(key)) return;
    const a=el("a","",label+" ↗");
    a.href=url.href;
    a.rel="noopener noreferrer";
    a.target="_blank";
    a.addEventListener("click", ev=>{
      if (window.parent === window) return;
      ev.preventDefault();
      window.parent.postMessage({jsonrpc:"2.0",id:nextRpcId++,method:"ui/open-link",params:{url:url.href}},"*");
    });
    parent.append(a);
  }

  function relative(at) {
    const delta=at-Date.now();
    const mins=Math.ceil(Math.abs(delta)/60000);
    const time=mins<60?mins+" мин":Math.floor(mins/60)+" ч "+mins%60+" мин";
    return !mins?"сейчас":delta>0?"через "+time:time+" назад";
  }

  function measure(parent,m) {
    if (!m) return;
    let value,used,max;
    switch(m.kind) {
      case "time": value=({due:"Срок ",fire:"Запуск ",reset:"Сброс ",cooldown:"Повтор ",since:""}[m.meaning]||"")+relative(m.at);break;
      case "count": value=m.value+(m.total===undefined?"":" / "+m.total);break;
      case "capacity":
        used=m.used;max=m.limit;
        value=used+" / "+(max===null?"∞":max??"?")+" "+m.unit;break;
      case "phase":
        used=m.step;max=m.total;
        value=m.name+(used===undefined?"":" "+used+(max===undefined?"":" / "+max));break;
      case "money": value="$"+m.amount;break;
      default:return;
    }
    const chip=el("span","fact"+(m.kind==="capacity"&&Number.isFinite(max)&&used>=max?" full":""),(m.label?m.label+" ":"")+value);
    if (Number.isFinite(max)&&max>0&&Number.isFinite(used)){
      const bar=el("progress","");
      bar.max=max;
      bar.value=used;
      chip.append(bar);
    }
    parent.append(chip);
  }

  function bounded(parent, value) {
    if (!Number.isFinite(value.done) || !Number.isFinite(value.total) || value.total <= 0) return;
    const bar = el("progress");
    bar.max = value.total;
    bar.value = value.done;
    bar.title = value.done + "/" + value.total;
    parent.append(bar, el("span", "", bar.title));
  }
  function validEstimate(n) {
    return Number.isInteger(n) && n > 0;
  }
  function forecasts(parent, value, summary) {
    const done = summary ? value.total > 0 && value.done >= value.total : value.state === "done";
    const source = value.estimateSource === "plan" ? "по плану" : value.estimateSource === "history" ? "по истории" : "";
    function metric(count, estimate, unit) {
      if (!validEstimate(estimate)) return;
      const actual = Number.isFinite(count) ? Math.max(0, count) : null;
      const overrun = actual !== null && actual > estimate;
      const chip = el("span", overrun ? "forecast overrun" : "forecast");
      chip.title = (overrun ? "Оценка превышена " : "Оценка ") + source;
      if (actual !== null && !overrun) {
        const track = el("span", "forecast-track");
        const fill = el("span", done ? "complete" : "held");
        const ratio = done ? 1 : Math.min(estimate - 1, actual) / estimate;
        fill.style.width = ratio * 100 + "%";
        track.append(fill);
        chip.append(track);
      }
      const label = actual === null ? "~" + estimate :
        overrun ? "! " + actual + "/~" + estimate : "~" + actual + "/" + estimate;
      chip.append(el("span", "", label + " " + unit));
      if (overrun) chip.append(el("strong", "", "+" + (actual-estimate)));
      parent.append(chip);
    }
    metric(value.toolCalls ?? 0, value.estimatedCalls, "вызовов");
    const rounds = summary ? (value.unit === "rounds" ? value.totalWork : null) : value.rounds ?? 0;
    metric(rounds, value.estimatedRounds, "р.");
  }
  function activity(node) {
    return [
      node.rounds != null && !validEstimate(node.estimatedRounds) && node.rounds+"r",
      node.toolCalls != null && !validEstimate(node.estimatedCalls) && node.toolCalls+" calls",
      node.activeTool, node.owner && "@"+node.owner
    ].filter(Boolean).join(" · ");
  }
  function branches(parent, nodes, level) {
    if (level > 3 || !Array.isArray(nodes) || !nodes.length) return;
    const states = {done:"✓", active:"●", waiting:"◷", blocked:"!", failed:"×", skipped:"–"};
    const list = el("ul");
    for (const n of nodes) {
      if (!n || !Object.hasOwn(states, n.state)) continue;
      const branch = el("li", n.critical ? "critical" : "");
      if (n.critical) branch.append(el("strong","star","★ "));
      branch.append(el("span","",states[n.state]+" "+n.title));
      bounded(branch, n);
      forecasts(branch, n, false);
      const meta = activity(n);
      if (meta) branch.append(el("small","activity",meta));
      branches(branch, n.children, level+1);
      list.append(branch);
    }
    parent.append(list);
  }
  function progress(row, p) {
    const box = el("div", "cpm");
    const lower = p.unit === "lower-bound";
    const sign = lower ? "≥" : "=";
    const head = el("div", "cpm-header", [
      "C"+sign+p.criticalSteps+" "+p.unit, "W"+sign+p.totalWork,
      "P="+(lower || p.parallelism == null ? "—" : p.parallelism+"×"),
      p.toolCalls != null && !validEstimate(p.estimatedCalls) && p.toolCalls+" calls"
    ].filter(Boolean).join(" · "));
    bounded(head, p);
    box.append(head);
    forecasts(box, p, true);
    const b = p.bottleneck;
    if (b) box.append(el("span","banner","◆ Узкое место · "+b.title+(b.owner ? " @"+b.owner : "")));
    branches(box, p.tree, 1);
    row.append(box);
  }
  function renderPayload(p) {
    receivedPayload=true;
    root.textContent="";
    if (p?.schemaVersion!==1 || !Array.isArray(p.sections) || new TextEncoder().encode(JSON.stringify(p)).length>8192) {
      root.append(el("p","banner","Формат сводки не поддерживается"));
      return;
    }
    const header=el("header","header");
    header.append(el("h1","title",p.title||"Niwa"),el("span","meta",[p.scope?.rootName,p.scope?.branch,p.scope?.session,relative(p.asOf)].filter(Boolean).join(" · ")));
    root.append(header);
    if(p.subtitle)root.append(el("p","meta",p.subtitle));
    if(p.notice||p.kind==="unavailable")root.append(el("p","banner",p.notice||"Данные недоступны"));
    else if(!p.sections.length)root.append(el("p","meta",p.scope?.reason||"Нет событий"));
    const symbols={urgent:"!",act:"◆",notice:"△",info:"i",quiet:"○"};
    for (const s of p.sections) {
      if(!s||!Array.isArray(s.items))continue;
      const box=el("section","section");
      const head=el("div","section-head");
      head.append(el("span","",s.title||s.id),el("span","",s.total??"?"));
      box.append(head);
    forecasts(box, p, true);
      if (s.status==="unavailable")box.append(el("p","banner","! Недоступно · "+(s.error||"нет ответа")));
      else {
        if(s.status==="stale")box.append(el("p","banner","△ Устарело · проверено "+relative(s.observedAt??p.asOf)));
        if(!s.items.length)box.append(el("p","meta","Нет событий"));
        for (const i of s.items) {
          if(!i)continue;
          const sev=Object.hasOwn(symbols,i.severity)&&typeof i.severity==="string"?i.severity:"quiet";
          const row=el("article","item "+sev);
          const title=el("div","");
          title.append(el("span","sev",symbols[sev]+" "+sev.toUpperCase()),el("strong","",i.title||i.short));
          row.append(title);
          if(i.subtitle)row.append(el("small","",i.subtitle));
          if(i.progress)progress(row,i.progress);
          const facts=el("div","facts");
          if(Array.isArray(i.measures))for(const m of i.measures)measure(facts,m);
          link(facts,i.cockpitUrl,"Открыть");
          if(facts.childNodes.length)row.append(facts);
          box.append(row);
        }
        if(s.total>s.items.length) {
          const label="Ещё "+(s.total-s.items.length);
          if(s.moreCockpitUrl)link(box,s.moreCockpitUrl,label);
          else box.append(el("p","meta",label+" · "+(s.moreTarget||p.target)));
        }
      }
      root.append(box);
    }
    if(p.truncated)root.append(el("p","banner",["Сводка сокращена",p.totalBytes&&p.totalBytes+" Б",p.readHint||p.openCommand].filter(Boolean).join(" · ")));
    const footer=el("footer","");
    footer.append(el("code","",p.openCommand||p.target));
    link(footer,p.cockpitUrl,"Открыть в Cockpit");
    root.append(footer);
  }

  function extractPayload(result) {
    if (!result || typeof result !== "object") return null;
    if (result.structuredContent && typeof result.structuredContent === "object") {
      return result.structuredContent;
    }
    if (result.schemaVersion === 1) return result;
    return null;
  }

  const pendingInit = new Map();
  window.addEventListener("message", (event) => {
    if (event.source !== window.parent || window.parent === window) return;
    const msg = event.data;
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;
    if (msg.method === "ui/notifications/host-context-changed") applyTheme(msg.params);
    if (msg.method === "ui/notifications/tool-input") generation += 1;
    if (msg.method === "ui/notifications/tool-result") {
      generation += 1;
      const payload = extractPayload(msg.params);
      if (payload) renderPayload(payload);
      return;
    }
    if (msg.id !== undefined && pendingInit.has(msg.id)) {
      const cb = pendingInit.get(msg.id);
      pendingInit.delete(msg.id);
      cb(msg);
    }
  });

  if (window.parent && window.parent !== window) {
    const initId = nextRpcId++;
    pendingInit.set(initId, (resp) => {
      const ctx = resp && resp.result && resp.result.hostContext;
      applyTheme(ctx);
      if (resp.result) window.parent.postMessage({jsonrpc:"2.0",method:"ui/notifications/initialized",params:{}},"*");
      const isGlobal = ctx && (ctx.entrypoint === "global" || ctx.displayMode === "global");
      if (isGlobal && !receivedPayload) {
        const callGen = ++generation;
        const callId = nextRpcId++;
        pendingInit.set(callId, (toolResp) => {
          if (callGen !== generation) return;
          const payload = extractPayload(toolResp && toolResp.result);
          if (payload) renderPayload(payload);
        });
        window.parent.postMessage({
          jsonrpc: "2.0",
          id: callId,
          method: "tools/call",
          params: { name: "niwa_open", arguments: {} },
        }, "*");
      }
    });
    window.parent.postMessage({
      jsonrpc: "2.0",
      id: initId,
      method: "ui/initialize",
      params: {
        appInfo: { name: "niwa-brief", version: "1.0.0" },
        appCapabilities: {},
        protocolVersion: "2026-01-26",
      },
    }, "*");
  }
})();
</script>
</body>
</html>
`;

/** Deterministic short build hash derived from the static HTML template. */
export const BRIEF_CARD_BUILD_HASH: string = createHash("sha256")
  .update(TEMPLATE_HTML)
  .digest("hex")
  .slice(0, 12);

/** Render the static, cacheable, strictly read-only MCP App HTML card. */
export function renderBriefCardHtml(buildHash: string = BRIEF_CARD_BUILD_HASH): string {
  const safeHash = /^[a-f0-9]{8,64}$/i.test(buildHash) ? buildHash : BRIEF_CARD_BUILD_HASH;
  return TEMPLATE_HTML.replace("__BUILD_HASH__", safeHash);
}
