export type ProjectSwitchSaveResult = {
  completedIds: string[];
  failedId: string | null;
  stale: boolean;
};

/** Save each current snapshot once; stop at the first failure or workspace change. */
export async function savePendingSequentially<T extends { id: string }>(
  ids: string[],
  getCurrent: (id: string) => T | null,
  save: (item: T) => Promise<boolean>,
  isCurrent: () => boolean,
): Promise<ProjectSwitchSaveResult> {
  const completedIds: string[] = [];
  for (const id of ids) {
    if (!isCurrent()) return { completedIds, failedId: null, stale: true };
    const current = getCurrent(id);
    if (!current) continue;
    if (!await save(current)) return { completedIds, failedId: id, stale: false };
    completedIds.push(id);
  }
  return { completedIds, failedId: null, stale: !isCurrent() };
}
