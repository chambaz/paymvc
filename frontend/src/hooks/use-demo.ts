import { operationState } from "../lib/operation";
import { refreshActivity } from "../lib/activity";
import { needsRecheck, requestState } from "@chain/browser";
import { useEffect, useRef, useState } from "react";
import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { deploymentKey, type Deployment } from "@chain/config";
import { readableError } from "@chain/errors";
import { recheckOnce } from "../lib/recovery";
import {
  accountFor,
  loadSession,
  newSession,
  saveSession,
  type Intent,
  type Session,
} from "@chain/session";
import {
  payments,
  readDashboard,
  readContacts,
  fundingBudget,
} from "@chain/payments";
import {
  UnknownOutcome,
  ResultPending,
  BroadcastUnavailable,
} from "@chain/transactions";

export function useDemo(config: Deployment) {
  const [session, setSession] = useState<Session | null>(null);
  const current = useRef<Session | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [corrupt, setCorrupt] = useState(false);
  const [storageBlocked, setStorageBlocked] = useState(false);
  const [writer, setWriter] = useState(false);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const mounted = useRef(true);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const [loadingMore, setLoadingMore] = useState(false);
  const loadOlder = useRef(false);
  const [verified, setVerified] = useState<Record<string, "Paid" | "Declined">>(
    {},
  );
  const cache = useQueryClient();
  const key = deploymentKey(config);

  useEffect(() => {
    mounted.current = true;
    let cancelled = false;
    let release: (() => void) | undefined;
    // Only a read-only tab reloads the saved session. The writer tab's copy is
    // the one that its running operation changes and saves.
    let holding = false;
    const waiting = new AbortController();
    const restore = () => {
      try {
        localStorage.getItem(key);
      } catch {
        setStorageBlocked(true);
        setError(storageMessage);
        setLoaded(true);
        return;
      }
      try {
        const saved = loadSession(config);
        if (addressOf(saved) !== addressOf(current.current))
          loadOlder.current = false;
        current.current = saved;
        setSession(saved);
        setCorrupt(false);
      } catch (error) {
        setError(readableError(error));
        setCorrupt(true);
      }
      setLoaded(true);
    };
    const follow = (event: StorageEvent) => {
      // A null key means that another tab cleared all storage.
      if (holding || (event.key !== null && event.key !== key)) return;
      restore();
    };
    restore();
    window.addEventListener("storage", follow);
    if (!navigator.locks) {
      setError(
        "This browser cannot protect a demo across tabs. Use a browser with Web Locks support.",
      );
    } else {
      const hold = async (lock: Lock | null) => {
        if (!lock || cancelled) return false;
        holding = true;
        restore();
        setWriter(true);
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return true;
      };
      // Try now; if another tab owns the session, wait and take over when it closes.
      void navigator.locks
        .request(key, { ifAvailable: true }, hold)
        .then((held) =>
          held || cancelled
            ? undefined
            : navigator.locks.request(key, { signal: waiting.signal }, hold),
        )
        .catch(() => undefined);
    }
    return () => {
      mounted.current = false;
      cancelled = true;
      waiting.abort();
      release?.();
      window.removeEventListener("storage", follow);
    };
  }, [key, config]);

  const dashboardKey = ["dashboard", key, addressOf(session)];
  type Entry = Awaited<ReturnType<typeof readDashboard>>["entries"][number];
  type History = Awaited<ReturnType<typeof refreshActivity<Entry>>>;
  const dashboard = useQuery({
    queryKey: dashboardKey,
    queryFn: () => {
      const wallet = current.current!;
      const priority = Object.keys(verified)[0];
      return refreshActivity<Entry>(
        cache.getQueryData<History>(dashboardKey),
        (before) => readDashboard(config, wallet, 50, before),
        needsRecheck,
        loadOlder.current,
        priority,
      ).then((history) => {
        const row =
          priority && history.entries.find((entry) => entry.id === priority);
        if (
          row &&
          !history.canReorganize &&
          !history.isCanonical &&
          requestState(row) === "Pending"
        )
          throw new Error(
            "The node is behind the confirmed request. Refresh to try again.",
          );
        return { ...history, checked: priority };
      });
    },
    enabled: Boolean(session?.ready),
    refetchInterval: busy ? false : 15_000,
    retry: 1,
  });

  const funding = useQuery({
    queryKey: ["funding", key, session ? accountFor(session).address : null],
    queryFn: () => fundingBudget(config, accountFor(current.current!).address),
    enabled: Boolean(session && !session.ready),
    refetchInterval: busy ? false : 15_000,
    retry: 1,
  });
  // A fresh read of the prioritized row supersedes the confirmation, even
  // when a reorganization has put the request back into Pending.
  useEffect(() => {
    const checked = dashboard.data?.checked;
    if (!checked) return;
    setVerified((current) => {
      if (!current[checked]) return current;
      const remaining = { ...current };
      delete remaining[checked];
      return remaining;
    });
  }, [dashboard.dataUpdatedAt, dashboard.data]);

  const contacts = useInfiniteQuery({
    queryKey: ["contacts", key, session ? accountFor(session).address : null],
    initialPageParam: 0n,
    queryFn: ({ pageParam }) =>
      readContacts(config, current.current!, pageParam),
    getNextPageParam: (page) => page.next,
    enabled: Boolean(session?.ready),
    retry: 1,
  });

  // Saves the session object that an operation changes, so that the signed
  // transaction it holds is on disk before broadcast.
  function persistFor(target: Session) {
    return () => {
      saveSession(target);
      // Native code mutates the working journal between saves. Keep the last
      // durable version visible if the next storage write fails.
      const snapshot = structuredClone(target);
      current.current = snapshot;
      setSession(snapshot);
    };
  }
  async function run(task: () => Promise<void>) {
    if (!writer || running.current) return false;
    running.current = true;
    setBusy(true);
    // Progress text belongs to one operation, so a new attempt starts without it.
    setMessage("");
    setError("");

    try {
      await task();
      // A balance read can lag or fail after the operation is verified.
      void cache.invalidateQueries({ queryKey: ["dashboard", key] });
      return true;
    } catch (error) {
      setMessage("");
      setError(readableError(error));

      return false;
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  async function start() {
    return run(async () => {
      if (storageBlocked) throw new Error(storageMessage);
      if (corrupt)
        throw new Error("Reset the unreadable session before starting again.");
      if (!current.current) {
        const created = await newSession(config);
        saveSession(created); // If storage fails, the key is not used.
        current.current = created;
        setSession({ ...created });
        setMessage("");
        return;
      }
      const saved = structuredClone(current.current);
      await recheckOnce(
        () => payments(config, saved, persistFor(saved), setMessage).setup(),
        (error) =>
          error instanceof UnknownOutcome || error instanceof ResultPending,
        () => setMessage("Checking your saved setup"),
        () => mounted.current,
      );
      setMessage("");
    });
  }
  async function act(intent: Intent) {
    return run(async () => {
      const saved = structuredClone(current.current);
      if (!saved) throw new Error("Start a demo first.");
      if (saved.intent && saved.intent.operation !== intent.operation)
        throw new Error("Resolve the previous operation first.");
      const save = persistFor(saved);
      // True once a transaction for this operation has been signed and saved.
      let signed = hasRecords(saved, intent.operation);
      const persist = () => {
        signed ||= hasRecords(saved, intent.operation);
        save();
      };
      saved.intent = intent;
      persist();
      try {
        await recheckOnce(
          () => payments(config, saved, persist, setMessage).execute(intent),
          (error) => error instanceof ResultPending,
          () => setMessage("Checking the saved payment result"),
          () => mounted.current,
        );
      } catch (error) {
        // A check before signing failed, so nothing can reach the chain.
        // Release the operation, so that the form stays editable.
        if (!signed && !unresolved(error)) {
          saved.intent = null;
          persist();
        }
        throw error;
      }
      // Clear evidence only after verifying the effect.
      forget(saved, intent.operation);
      saved.intent = null;
      persist();
      if (intent.action === "approve" || intent.action === "decline") {
        setVerified((current) => ({
          ...current,
          [intent.id]: intent.action === "approve" ? "Paid" : "Declined",
        }));
      }
      const result = {
        send: "Payment confirmed",
        request: "Request created",
        approve: "Request paid",
        decline: "Request declined",
      };
      setMessage(`${result[intent.action]}: ${intent.amount} credits.`);
    });
  }
  function dismissFailed() {
    const saved = current.current;
    if (!saved?.intent || running.current || !writer) return;

    // Even a successful receipt still needs application-effect verification.
    if (operationState(false, saved) !== "failed") return;
    try {
      persistFor({ ...saved, intent: null })();
      setError("");
    } catch (error) {
      setError(readableError(error));
    }
  }
  function reset() {
    if (!writer || running.current) return;
    try {
      localStorage.removeItem(key);
    } catch {
      setError(
        "Browser storage is unavailable. Enable storage, then reset this demo.",
      );
      return;
    }
    current.current = null;
    setSession(null);
    setCorrupt(false);
    setMessage("");
    setError("");

    loadOlder.current = false;
    cache.removeQueries({ queryKey: ["dashboard", key] });
    setVerified({});
    cache.removeQueries({ queryKey: ["contacts", key] });
    cache.removeQueries({ queryKey: ["funding", key] });
  }
  const operation = operationState(busy, session);
  return {
    session,
    loaded,
    operation,
    corrupt,
    writer,
    busy,
    message,
    error,

    dashboard,
    verified,
    contacts,
    // Directory pages can overlap when registrations arrive between reads.
    contactAddresses: [
      ...new Set(contacts.data?.pages.flatMap((page) => page.addresses) ?? []),
    ],
    funding,
    start,
    act,
    reset,
    dismissFailed,
    loadingMore,
    more: () => {
      if (loadOlder.current) return;
      loadOlder.current = true;
      setLoadingMore(true);
      void dashboard.refetch().finally(() => {
        loadOlder.current = false;
        setLoadingMore(false);
      });
    },
    refresh: () => Promise.all([dashboard.refetch(), contacts.refetch()]),
  };
}

const storageMessage =
  "Browser storage is unavailable. Enable storage for this site, then reload. No wallet was created.";

/** The outcome is not known yet, so the operation must stay saved. */
function unresolved(error: unknown) {
  return (
    error instanceof UnknownOutcome ||
    error instanceof BroadcastUnavailable ||
    error instanceof ResultPending
  );
}

function hasRecords(session: Session, operation: string) {
  return Object.keys(session.journal).some((label) =>
    label.startsWith(operation),
  );
}

function forget(session: Session, operation: string) {
  for (const label of Object.keys(session.journal))
    if (label.startsWith(operation)) delete session.journal[label];
}

function addressOf(session: Session | null) {
  return session ? accountFor(session).address : null;
}
