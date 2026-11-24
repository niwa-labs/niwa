import { PageHeading } from "@niwa-labs/ui-kit";
import {
  Slot,
  SlotPart,
  useSlot,
  useNavigate,
  useStreamStatus,
  type HomeTileProps,
  type RegisteredContribution,
} from "@niwa-labs/cockpit-sdk";
import { useState, useCallback, useLayoutEffect, useRef, type ReactNode } from "react";

type Part = RegisteredContribution<HomeTileProps>;
function HomeTile({
  place,
  part,
  project,
  report,
}: {
  place: "home.main" | "home.tile";
  part: Part;
  project: string;
  report: (key: string, dirs: readonly string[]) => void;
}) {
  const reportProjects = useCallback(
    (dirs: readonly string[]) => report(place + "/" + part.plugin + "/" + part.key, dirs),
    [report, place, part],
  );
  return <SlotPart place={place} contribution={part} props={{ project, reportProjects }} />;
}

export function Home({ project = "", panel }: {
  project?: string;
  panel?: { address: string; title: string; scroll: boolean; content: ReactNode };
}) {
  const main = useSlot("home.main");
  const side = useSlot("home.tile");
  const navigate = useNavigate();
  const panelRef = useRef<HTMLElement>(null);
  const panelAddress = panel?.address;
  useLayoutEffect(() => {
    const aside = panelRef.current;
    if (!panelAddress || !aside) return;
    const fitPanel = () => {
      const top = Math.max(0, aside.getBoundingClientRect().top);
      aside.style.setProperty("--desk-panel-top", top + "px");
    };
    fitPanel();
    const layout = new ResizeObserver(fitPanel);
    if (aside.parentElement) layout.observe(aside.parentElement);
    window.addEventListener("scroll", fitPanel, { passive: true });
    window.addEventListener("resize", fitPanel);
    return () => {
      layout.disconnect();
      window.removeEventListener("scroll", fitPanel);
      window.removeEventListener("resize", fitPanel);
      aside.style.removeProperty("--desk-panel-top");
    };
  }, [panelAddress]);
  const [sources, setSources] = useState<Record<string, readonly string[]>>({});
  const { seq } = useStreamStatus();
  const report = useCallback((key: string, dirs: readonly string[]) => {
    setSources((old) => (old[key] === dirs ? old : { ...old, [key]: dirs }));
  }, []);
  const directories = [...new Set(Object.values(sources).flat())].sort();
  const overview = project ? "/?project=" + encodeURIComponent(project) : "/";
  return (
    <div data-slot="home" className="desk-page">
      <PageHeading title="Ход запусков" meta={<a href="/journal">Журнал · {seq}</a>}>
        {(directories.length > 0 || project) && (
          <label>
            Проект{" "}
            <select
              aria-label="Проект"
              value={project}
              onChange={(e) =>
                navigate(e.target.value ? "/?project=" + encodeURIComponent(e.target.value) : "/", { replace: true })
              }
            >
              <option value="">Все проекты</option>
              {directories.map((dir) => (
                <option key={dir} value={dir}>
                  {dir.split("/").filter(Boolean).slice(-2).join("/") || dir}
                </option>
              ))}
            </select>
          </label>
        )}
      </PageHeading>
      <Slot name="home.summary" props={{ project }} />
      <div className="desk-columns">
        <div>
          {main.map((part) => (
            <HomeTile key={part.plugin + "/" + part.key} place="home.main" part={part} project={project} report={report} />
          ))}
        </div>
        {(side.length > 0 || panel) && (
          <aside ref={panelRef} aria-label={panel?.title ?? "Сводка"} className={panel ? "desk-home-chat" : undefined}>
            <div hidden={panel !== undefined}>
              {side.map((part) => (
                <HomeTile key={part.plugin + "/" + part.key} place="home.tile" part={part} project={project} report={report} />
              ))}
            </div>
            {panel && <>
              <div className="desk-tools">
                <button className="desk-disclose" type="button" onClick={() => navigate(overview, { replace: true })}>
                  ← К сводке
                </button>
                <a href={panel.address}>Открыть отдельно</a>
              </div>
              {panel.scroll ? <div className="desk-home-detail">{panel.content}</div> : panel.content}
            </>}
          </aside>
        )}
      </div>
      {!main.length && !side.length && !panel && <p>Подключённые плагины пока не добавили разделов на пульт.</p>}
    </div>
  );
}
