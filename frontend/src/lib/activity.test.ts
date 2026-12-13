import { expect, it } from "vitest";
import { refreshActivity } from "./activity";

const rows = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    id: String(count - index),
    pending: false,
  }));

function history(count: number) {
  let entries = rows(count);
  const reads: (bigint | undefined)[] = [];
  const read = async (before?: bigint) => {
    reads.push(before);
    const index = before === undefined ? 0 : entries.length - Number(before);
    return {
      count: BigInt(entries.length),
      balance: 91n,
      entries: entries.slice(index, index + 50),
    };
  };
  const update = (
    previous?: Awaited<
      ReturnType<typeof refreshActivity<(typeof entries)[number]>>
    >,
    more = false,
    resolvedId?: string,
  ) =>
    refreshActivity(previous, read, (entry) => entry.pending, more, resolvedId);
  return {
    update,
    reads,
    replace(next: typeof entries) {
      entries = next;
    },
  };
}

it.each([50, 250, 1000])(
  "polls a fixed number of pages after loading %i rows",
  async (count) => {
    const { update, reads } = history(count);
    let state = await update();
    while (state.entries.length < count) {
      reads.length = 0;
      state = await update(state, true);
      expect(reads).toHaveLength(2);
    }
    reads.length = 0;
    expect((await update(state)).entries).toEqual(rows(count));
    expect(reads).toEqual([undefined]);
  },
);

it("preserves the oldest row across a burst and discards incompatible history", async () => {
  const { update, replace } = history(160);
  const previous = await update(await update(), true);
  replace(rows(283));
  const next = await update(previous);
  expect(next.entries).toEqual(rows(283).slice(0, 223));
  const fork = rows(283);
  fork[0]!.id = "replacement";
  replace(fork);
  expect((await update(next)).entries).toEqual(fork.slice(0, 50));
});

it("rotates through old pending requests even when the first stays open", async () => {
  const { update, replace, reads } = history(150);
  const pending = rows(150);
  pending[50]!.pending = true;
  pending[130]!.pending = true;
  replace(pending);
  const previous = await update(await update(await update(), true), true);
  const resolved = rows(150);
  resolved[50]!.pending = true;
  replace(resolved);
  reads.length = 0;
  const next = await update(await update(previous));
  expect(next.entries).toEqual(resolved);
  expect(reads).toEqual([undefined, 100n, undefined, 20n]);
});

it("bounds a long offline gap and restores the old range incrementally", async () => {
  const { update, replace, reads } = history(150);
  let state = await update(await update(), true);
  replace(rows(1150));
  for (let i = 0; i < 22; i++) {
    reads.length = 0;
    state = await update(state);
    expect(reads.length).toBeLessThanOrEqual(2);
  }
  expect(state.entries).toEqual(rows(1150).slice(0, 1100));
});

it("checks loaded pending requests while catching up", async () => {
  const { update, replace, reads } = history(100);
  const old = await update();
  const burst = rows(1100);
  burst[50]!.pending = true;
  replace(burst);
  const state = await update(await update(old));
  replace(rows(1100));
  reads.length = 0;
  const next = await update(state);
  expect(next.entries[50]?.pending).toBe(false);
  expect(reads).toEqual([undefined, 1050n, 1000n]);
});

it("checks the resolved request before another pending page", async () => {
  const { update, replace, reads } = history(150);
  const original = rows(150);
  original[50]!.pending = true;
  original[130]!.pending = true;
  replace(original);
  const state = await update(await update(await update(), true), true);
  replace(rows(150));
  reads.length = 0;
  const next = await update(state, false, "20");
  expect(next.entries[130]?.pending).toBe(false);
  expect(reads).toEqual([undefined, 20n]);
});

it("revisits a terminal request when its confirmation can be reorganized", async () => {
  const { update } = history(100);
  const state = await update(await update(), true);
  const entries = rows(100);
  entries[75]!.pending = true;
  const next = await refreshActivity(
    state,
    async (before) => ({
      ...state,
      entries: before ? entries.slice(75) : entries.slice(0, 50),
    }),
    (entry) => entry.id === "25",
    false,
  );
  expect(next.entries).toEqual(entries);
});

it("drops older pages when a reorganization leaves the head IDs intact", async () => {
  const { update } = history(100);
  const previous = await update(await update(), true);
  const result = await update({ ...previous, isCanonical: async () => false });
  expect(result.entries).toEqual(rows(100).slice(0, 50));
});

it("does not publish partial history after a failed older read", async () => {
  const { update } = history(100);
  const previous = await update();
  await expect(
    refreshActivity(
      previous,
      async (before) => {
        if (before !== undefined) throw new Error("offline");
        return { ...previous, balance: 80n };
      },
      () => false,
      true,
    ),
  ).rejects.toThrow("offline");
  expect(previous.balance).toBe(91n);
  expect(previous.entries).toHaveLength(50);
});
