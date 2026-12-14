/** A newest-first, contiguous slice of one account's creation history. */
type Snapshot<T> = {
  count: bigint;
  entries: T[];
  balance: bigint;
  canReorganize?: boolean;
  isCanonical?: () => Promise<boolean>;
};
type History<T> = Snapshot<T> & {
  nextCheck?: bigint;
  catchUpTo?: bigint;
  requested?: number;
};
const pageSize = 50;
// Keep a small overlap for arrivals. Only Load more can grow the budget.
const arrivalBuffer = 4 * pageSize;

/** Read the head on every refresh. Revisit at most one old request page per poll. */
export async function refreshActivity<T extends { id: string }>(
  previous: History<T> | undefined,
  read: (before?: bigint) => Promise<Snapshot<T>>,
  needsCheck: (entry: T) => boolean,
  more: boolean,
  resolvedId?: string,
): Promise<History<T>> {
  const head = await read();
  if (!previous) return head;
  if (head.count < previous.count) {
    if (previous.isCanonical && !(await previous.isCanonical())) return head;
    throw new Error("Activity is behind the last read. Refresh to try again.");
  }
  const requested = (previous.requested ?? pageSize) + (more ? pageSize : 0);
  const capacity = requested + arrivalBuffer;
  const floor = head.count - BigInt(capacity);
  const entries = [...head.entries];
  let before = head.count - BigInt(entries.length);
  const oldest = previous.count - BigInt(previous.entries.length);

  // Fetch missing arrivals, including a page of overlap to verify continuity.
  async function page(cursor: bigint) {
    const result = await read(cursor);
    const expected = cursor < BigInt(pageSize) ? Number(cursor) : pageSize;
    if (result.count < cursor || result.entries.length !== expected)
      throw new Error(
        "Activity changed during this read. Refresh to try again.",
      );
    return result.entries;
  }
  // Don't block the current balance on an arbitrarily long offline interval.
  // Restore the loaded range in bounded batches on subsequent refreshes.
  const target = previous.catchUpTo ?? oldest;
  const goal = target > floor ? target : floor;
  if (head.count - previous.count >= BigInt(arrivalBuffer))
    return { ...head, requested, catchUpTo: goal };
  while (before >= previous.count && before > 0n && previous.entries.length) {
    const gap = await page(before);
    entries.push(...gap);
    before -= BigInt(gap.length);
  }
  if (before > oldest) {
    // A reorganization can change an older approval without changing any IDs.
    if (previous.isCanonical && !(await previous.isCanonical())) return head;
    const overlap = Number(previous.count - before);
    for (let index = 0; index < overlap; index++) {
      const current = entries[entries.length - overlap + index]!;
      if (current.id !== previous.entries[index]!.id) return head;
    }
    entries.push(...previous.entries.slice(overlap));
    before = oldest;
  }
  let nextCheck = previous.nextCheck;
  const selected =
    resolvedId === undefined
      ? -1
      : entries.findIndex((entry) => entry.id === resolvedId);
  if (!more || selected >= pageSize) {
    // Absolute positions keep the rotation stable when new entries arrive.
    const start = Math.max(
      pageSize,
      Number(head.count - (nextCheck ?? head.count)),
    );
    const find = (from: number) =>
      entries.findIndex((entry, i) => i >= from && needsCheck(entry));
    let index = selected >= pageSize ? selected : find(start);
    if (index < 0 && start > pageSize) index = find(pageSize);
    if (index >= 0) {
      const cursor = head.count - BigInt(index);
      const batch = (await page(cursor)).slice(0, entries.length - index);
      if (
        batch.some((entry, offset) => entry.id !== entries[index + offset]!.id)
      )
        return head;
      entries.splice(index, batch.length, ...batch);
      nextCheck = cursor - BigInt(batch.length);
    }
  }
  // Catch-up has its own one-page budget so it cannot starve status checks.
  if ((more || before > goal) && before > 0n) {
    const older = await page(before);
    entries.push(...older);
    before -= BigInt(older.length);
  }
  // A lagging node may report the same count but an older request state.
  if (!head.canReorganize && !head.isCanonical) {
    const arrivals = Number(head.count - previous.count);
    for (let i = arrivals; i < entries.length; i++) {
      const prior = previous.entries[i - arrivals];
      const row = entries[i]!;
      if (prior?.id === row.id && !needsCheck(prior) && needsCheck(row))
        throw new Error(
          "Activity is behind the last read. Refresh to try again.",
        );
    }
  }
  return {
    ...head,
    entries: entries.slice(0, capacity),
    requested,
    nextCheck,
    catchUpTo: before > goal ? goal : undefined,
  };
}
