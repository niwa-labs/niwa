import {
  CriticalPathStrip,
  ProgressTree,
  formatTarget,
  target,
  useNavigation,
  type GlanceDoc,
  type Item,
  type ProgressSummary,
} from "@niwa-labs/ui";

type Activity = { item: Item; progress: ProgressSummary; stale: boolean };
function addresses(i: Item) {
  return [formatTarget({ type: "entity", ref: i.subject }), formatTarget(i.open)];
}
export function activityIndex(doc?: GlanceDoc | null, stale = false) {
  const index = new Map<string, Activity>();
  for (const section of doc?.sections ?? []) {
    if (section.status === "unavailable") continue;
    for (const item of section.items) {
      if (!item.progress) continue;
      const activity = { item, progress: item.progress, stale: stale || section.status === "stale" };
      for (const address of addresses(item)) index.set(address, activity);
    }
  }
  return index;
}

export function ActivityDetails({
  progress,
  item,
  stale,
}: {
  progress?: ProgressSummary;
  item?: Item;
  stale?: boolean;
}) {
  const nav = useNavigation();
  if (!progress) return null;
  return (
    <details className="activity">
      <summary>
        {item && <strong>{item.title || item.short}</strong>}
        {stale && <small>△ Устарело</small>}
        <CriticalPathStrip progress={progress} layout="pane" />
      </summary>
      <ProgressTree progress={progress} showSummary={false} />
      {item && <button onClick={() => nav.navigate(item.open)}>Открыть объект ↗</button>}
    </details>
  );
}

export function HomeActivity({
  index,
  board,
}: {
  index: ReturnType<typeof activityIndex>;
  board?: GlanceDoc | null;
}) {
  // A home row with a summary already exposes its own disclosure.
  const nav = useNavigation();
  const present = activityIndex(board);
  const items = [...index.entries()].flatMap(([key, entry]) =>
    key === addresses(entry.item)[0] && !present.has(key) ? [entry] : [],
  );
  if (!items.length) return null;
  return (
    <section className="home-activity" aria-label="Прогресс">
      <h2>
        Прогресс <small>{items.length}</small>
      </h2>
      {items.slice(0, 3).map((entry) => (
        <ActivityDetails key={entry.item.id} {...entry} />
      ))}
      {items.length > 3 && (
        <button className="nw-link" onClick={() => nav.navigate(target.view("progress"))}>
          Ещё {items.length - 3} →
        </button>
      )}
    </section>
  );
}
