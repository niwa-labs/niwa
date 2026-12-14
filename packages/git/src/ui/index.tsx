/** Trusted browser UI module for `@niwa-labs/git` (`git.workspace`). */

import {
  defineScreen,
  target,
  useAction,
  useLive,
  useNavigation,
  useNiwa,
  type ScreenComponentProps,
  type UiModuleBundle,
} from "@niwa-labs/ui";
import { Alert, Badge, Button, Card, CopyValue, EmptyState, Input, PageSection } from "@niwa-labs/ui-kit";
import { useCallback, useEffect, useState } from "react";

import type { RootItem, WorktreeListItem } from "../actions.ts";
import type { RootRecord } from "../record-types.ts";

interface GitWorkspaceParams extends Record<string, unknown> {
  readonly root?: string;
  readonly worktree?: string;
}

const DEFAULT_PIN_HOLDER = "owner:cockpit";

function GitWorkspaceView({ params, layout }: ScreenComponentProps<GitWorkspaceParams>) {
  const client = useNiwa();
  const nav = useNavigation();

  const [roots, setRoots] = useState<RootRecord[] | null>(null);
  const [selectedRootDetail, setSelectedRootDetail] = useState<RootItem | null>(null);
  const [rootsError, setRootsError] = useState<string | null>(null);

  const [worktrees, setWorktrees] = useState<WorktreeListItem[] | null>(null);
  const [worktreesError, setWorktreesError] = useState<string | null>(null);

  // Register root form state
  const [regLocal, setRegLocal] = useState("");
  const [regName, setRegName] = useState("");
  const [regBase, setRegBase] = useState("");

  // Create worktree form state
  const [wtRepo, setWtRepo] = useState("");
  const [wtBase, setWtBase] = useState("");
  const [wtDesc, setWtDesc] = useState("");
  const [wtHolder, setWtHolder] = useState("");

  // Pin holder per worktree
  const [pinHolder, setPinHolder] = useState(DEFAULT_PIN_HOLDER);
  const [actionMessage, setActionMessage] = useState<string | null>(null);

  const registerRoot = useAction<
    { local: string; name?: string; base?: string },
    RootItem
  >("git.root.register");
  const unregisterRoot = useAction<{ id: string; rev: number }, { id: string; removed: boolean }>("git.root.unregister");
  const createWorktree = useAction<
    { repo: string; description: string; base?: string; holder?: string },
    { id: string; path: string }
  >("git.worktree.create");
  const pinWorktree = useAction<{ id: string; holder: string }, { id: string; pinned: true }>("git.worktree.pin");
  const unpinWorktree = useAction<{ id: string; holder: string }, { id: string; unpinned: boolean }>("git.worktree.unpin");
  const removeWorktree = useAction<{ id: string; force?: boolean }, { id: string; removed: boolean }>("git.worktree.remove");
  const observeHeads = useAction<Record<string, unknown>, { movedCount: number }>("git.head.observe");

  const loadRoots = useCallback(async () => {
    setRootsError(null);
    try {
      const res = await client.call<{ items: RootRecord[]; nextCursor: string | null }>("git.root.list", {
        limit: 50,
      });
      setRoots(res.items);
    } catch (err) {
      setRootsError(err instanceof Error ? err.message : "Не удалось загрузить корни репозиториев.");
    }
  }, [client]);

  const loadSelectedRoot = useCallback(async () => {
    if (!params.root) {
      setSelectedRootDetail(null);
      return;
    }
    try {
      const detail = await client.call<RootItem>("git.root.get", { id: params.root });
      setSelectedRootDetail(detail);
      setWtRepo((prev) => (prev === "" ? detail.local : prev));
    } catch {
      setSelectedRootDetail(null);
    }
  }, [client, params.root]);

  const loadWorktrees = useCallback(async () => {
    setWorktreesError(null);
    try {
      const res = await client.call<{ items: WorktreeListItem[] }>("git.worktree.list", {
        limit: 50,
      });
      setWorktrees(res.items);
    } catch (err) {
      setWorktreesError(err instanceof Error ? err.message : "Не удалось загрузить рабочие деревья.");
    }
  }, [client]);

  const refreshAll = useCallback(() => {
    void loadRoots();
    void loadSelectedRoot();
    void loadWorktrees();
  }, [loadRoots, loadSelectedRoot, loadWorktrees]);

  useEffect(() => {
    refreshAll();
  }, [refreshAll]);

  useLive("git.*", {
    onEvent: () => refreshAll(),
  });

  const handleRegisterRoot = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!regLocal.trim()) return;
    setActionMessage(null);
    try {
      const created = await registerRoot.call({
        local: regLocal.trim(),
        ...(regName.trim() ? { name: regName.trim() } : {}),
        ...(regBase.trim() ? { base: regBase.trim() } : {}),
      });
      setRegLocal("");
      setRegName("");
      setRegBase("");
      setActionMessage(`Корень «${created.root.name}» зарегистрирован.`);
      refreshAll();
    } catch {
      // Error is surfaced by `registerRoot.error`.
    }
  };

  const handleUnregisterRoot = async (root: RootRecord) => {
    setActionMessage(null);
    try {
      await unregisterRoot.call({ id: root.id, rev: root.rev });
      setActionMessage(`Корень «${root.name}» удалён из реестра.`);
      refreshAll();
    } catch {
      // Error is surfaced by `unregisterRoot.error`.
    }
  };

  const handleCreateWorktree = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!wtRepo.trim() || !wtDesc.trim()) return;
    setActionMessage(null);
    try {
      const created = await createWorktree.call({
        repo: wtRepo.trim(),
        description: wtDesc.trim(),
        ...(wtBase.trim() ? { base: wtBase.trim() } : {}),
        ...(wtHolder.trim() ? { holder: wtHolder.trim() } : {}),
      });
      setWtDesc("");
      setWtBase("");
      setWtHolder("");
      setActionMessage(`Создано рабочее дерево ${created.id}.`);
      refreshAll();
    } catch {
      // Error is surfaced by `createWorktree.error`.
    }
  };

  const handlePin = async (id: string) => {
    const holder = pinHolder.trim() || DEFAULT_PIN_HOLDER;
    setActionMessage(null);
    try {
      await pinWorktree.call({ id, holder });
      setActionMessage(`Дерево ${id} закреплено (${holder}).`);
      refreshAll();
    } catch {
      // Error is surfaced by `pinWorktree.error`.
    }
  };

  const handleUnpin = async (id: string) => {
    const holder = pinHolder.trim() || DEFAULT_PIN_HOLDER;
    setActionMessage(null);
    try {
      await unpinWorktree.call({ id, holder });
      setActionMessage(`Закрепление ${holder} снято с ${id}.`);
      refreshAll();
    } catch {
      // Error is surfaced by `unpinWorktree.error`.
    }
  };

  const handleRemove = async (id: string, force = false) => {
    setActionMessage(null);
    try {
      await removeWorktree.call({ id, ...(force ? { force: true } : {}) });
      setActionMessage(`Дерево ${id} удалено.`);
      refreshAll();
    } catch {
      // Error is surfaced by `removeWorktree.error`.
    }
  };

  const handleObserve = async () => {
    setActionMessage(null);
    try {
      const res = await observeHeads.call({});
      setActionMessage(`Проверка HEAD завершена: обновлено ${String(res.movedCount)}.`);
      refreshAll();
    } catch {
      // Error is surfaced by `observeHeads.error`.
    }
  };

  const activeError =
    registerRoot.error ??
    unregisterRoot.error ??
    createWorktree.error ??
    pinWorktree.error ??
    unpinWorktree.error ??
    removeWorktree.error ??
    observeHeads.error;

  return (
    <div className="flex min-w-0 flex-col gap-4" data-slot="git-workspace">
      {actionMessage && (
        <p role="status" className="rounded-md bg-muted px-3 py-2 text-sm text-foreground">
          {actionMessage}
        </p>
      )}
      {activeError && <Alert>{activeError.message}</Alert>}

      <PageSection
        title="Зарегистрированные корни"
        actions={
          <Button size="sm" variant="outline" disabled={observeHeads.pending} onClick={() => void handleObserve()}>
            Проверить HEAD
          </Button>
        }
      >
        {rootsError ? (
          <Alert>{rootsError}</Alert>
        ) : roots === null ? (
          <p role="status" className="text-sm text-muted-foreground">
            Загружаю корни…
          </p>
        ) : roots.length === 0 ? (
          <EmptyState title="Корни репозиториев не зарегистрированы">
            <p className="text-sm text-muted-foreground">Зарегистрируйте локальный репозиторий ниже.</p>
          </EmptyState>
        ) : (
          <ul className="divide-y" data-slot="git-roots-list">
            {roots.map((root) => {
              const selected = params.root === root.id;
              return (
                <li
                  key={root.id}
                  data-selected={selected ? "true" : undefined}
                  className="flex min-w-0 flex-col gap-2 py-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        className="text-left text-base font-semibold hover:underline"
                        onClick={() => nav.navigate(target.screen("git.workspace", { root: root.id }))}
                      >
                        {root.name}
                      </button>
                      <Badge variant={selected ? "default" : "secondary"}>{root.base}</Badge>
                      <Badge variant="outline">{root.source}</Badge>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <CopyValue value={root.id} name="Скопировать ID корня" />
                      {root.source === "action" && (
                        <Button
                          size="xs"
                          variant="destructive"
                          disabled={unregisterRoot.pending}
                          onClick={() => void handleUnregisterRoot(root)}
                        >
                          Убрать
                        </Button>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    {root.remote !== null ? (
                      <span className="font-mono">
                        {root.remote.host}/{root.remote.path}
                      </span>
                    ) : (
                      <span>Локальный репозиторий</span>
                    )}
                    {selected && selectedRootDetail && (
                      <span className="font-mono wrap-anywhere">{selectedRootDetail.local}</span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        {layout !== "pane" && (
          <Card className="mt-4 p-3">
            <h4 className="mb-2 text-sm font-semibold">Зарегистрировать корень</h4>
            <form className="flex flex-col gap-2" onSubmit={(e) => void handleRegisterRoot(e)}>
              <Input
                aria-label="Путь к репозиторию"
                placeholder="/path/to/repo"
                value={regLocal}
                onChange={(e) => setRegLocal(e.target.value)}
                required
              />
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <Input
                  aria-label="Название (необязательно)"
                  placeholder="Название (необязательно)"
                  value={regName}
                  onChange={(e) => setRegName(e.target.value)}
                />
                <Input
                  aria-label="Базовая ветка (необязательно)"
                  placeholder="Базовая ветка (например, main)"
                  value={regBase}
                  onChange={(e) => setRegBase(e.target.value)}
                />
              </div>
              <div>
                <Button type="submit" size="sm" disabled={registerRoot.pending || !regLocal.trim()}>
                  Зарегистрировать
                </Button>
              </div>
            </form>
          </Card>
        )}
      </PageSection>

      <PageSection
        title="Рабочие деревья"
        actions={
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            Держатель pin
            <Input
              aria-label="Ключ держателя pin"
              className="h-7 w-40 px-2 text-xs"
              value={pinHolder}
              onChange={(e) => setPinHolder(e.target.value)}
            />
          </label>
        }
      >
        {worktreesError ? (
          <Alert>{worktreesError}</Alert>
        ) : worktrees === null ? (
          <p role="status" className="text-sm text-muted-foreground">
            Загружаю рабочие деревья…
          </p>
        ) : worktrees.length === 0 ? (
          <EmptyState title="Активных рабочих деревьев нет">
            <p className="text-sm text-muted-foreground">Создайте изолированное рабочее дерево ниже.</p>
          </EmptyState>
        ) : (
          <ul className="divide-y" data-slot="git-worktrees-list">
            {worktrees.map((wt) => {
              const selected = params.worktree === wt.id;
              const branch = wt.branch ?? wt.id;
              return (
                <li
                  key={wt.id}
                  data-selected={selected ? "true" : undefined}
                  className="flex min-w-0 flex-col gap-2 py-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        className="font-mono text-sm font-semibold text-primary hover:underline"
                        onClick={() => nav.navigate(target.screen("git.workspace", { worktree: wt.id }))}
                      >
                        {branch}
                      </button>
                      <Badge variant={wt.state === "ok" ? "secondary" : "destructive"}>{wt.state}</Badge>
                      {wt.pinned && <Badge variant="default">Закреплено</Badge>}
                      {wt.dirty && <Badge variant="destructive">dirty</Badge>}
                      {wt.aheadOfBase !== undefined && wt.aheadOfBase > 0 && (
                        <Badge variant="outline">+{wt.aheadOfBase} ahead</Badge>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={pinWorktree.pending}
                        onClick={() => void handlePin(wt.id)}
                      >
                        Закрепить
                      </Button>
                      {wt.pinned && (
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={unpinWorktree.pending}
                          onClick={() => void handleUnpin(wt.id)}
                        >
                          Открепить
                        </Button>
                      )}
                      <Button
                        size="xs"
                        variant="destructive"
                        disabled={removeWorktree.pending}
                        onClick={() => void handleRemove(wt.id, false)}
                      >
                        Удалить
                      </Button>
                    </div>
                  </div>
                  <p className="text-sm wrap-anywhere">{wt.description}</p>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground font-mono wrap-anywhere">
                    <span>{wt.path}</span>
                    {wt.base && <span>· base {wt.base}</span>}
                    {wt.head && <span>· {wt.head.slice(0, 7)}</span>}
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        {layout !== "pane" && (
          <Card className="mt-4 p-3">
            <h4 className="mb-2 text-sm font-semibold">Создать рабочее дерево</h4>
            <form className="flex flex-col gap-2" onSubmit={(e) => void handleCreateWorktree(e)}>
              <Input
                aria-label="Путь к исходному репозиторию"
                placeholder="/path/to/repo"
                value={wtRepo}
                onChange={(e) => setWtRepo(e.target.value)}
                required
              />
              <Input
                aria-label="Описание задачи"
                placeholder="Краткое описание (3–60 символов)"
                value={wtDesc}
                onChange={(e) => setWtDesc(e.target.value)}
                required
              />
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <Input
                  aria-label="Базовая ветка или коммит (необязательно)"
                  placeholder="База (необязательно)"
                  value={wtBase}
                  onChange={(e) => setWtBase(e.target.value)}
                />
                <Input
                  aria-label="Закрепить за держателем (необязательно)"
                  placeholder="Holder pin (необязательно)"
                  value={wtHolder}
                  onChange={(e) => setWtHolder(e.target.value)}
                />
              </div>
              <div>
                <Button
                  type="submit"
                  size="sm"
                  disabled={createWorktree.pending || !wtRepo.trim() || !wtDesc.trim()}
                >
                  Создать дерево
                </Button>
              </div>
            </form>
          </Card>
        )}
      </PageSection>
    </div>
  );
}

export const GitWorkspaceScreen = defineScreen<GitWorkspaceParams>({
  id: "git.workspace",
  title: "Git",
  layouts: ["full", "pane"],
  component: GitWorkspaceView,
});

const bundle: UiModuleBundle = {
  id: "git",
  screens: {
    "git.workspace": GitWorkspaceScreen,
  },
};

export default bundle;
