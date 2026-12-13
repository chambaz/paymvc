/** Only an intent with no outstanding transaction can be dismissed. */
export type Operation = "idle" | "running" | "recheck" | "verify" | "failed";

export function operationState(
  busy: boolean,
  session: {
    intent: { operation: string } | null;
    journal: Record<string, { confirmed: boolean }>;
  } | null,
): Operation {
  if (busy) return "running";
  if (!session?.intent) return "idle";
  const { operation } = session.intent;
  const attempts = Object.entries(session.journal).filter(([key]) =>
    key.startsWith(operation),
  );
  if (!attempts.length) return "failed";
  return attempts.every(([, record]) => record.confirmed)
    ? "verify"
    : "recheck";
}
