import { expect, it } from "vitest";
import { operationState } from "./operation";

it("offers dismissal only when no attempt for this intent remains", () => {
  const intent = { operation: "send" };
  const done = { confirmed: true };
  const saved = { confirmed: false };
  expect(operationState(false, null)).toBe("idle");
  expect(operationState(false, { intent, journal: { register: done } })).toBe(
    "failed",
  );
  expect(operationState(false, { intent, journal: { send: done } })).toBe(
    "verify",
  );
  expect(
    operationState(false, { intent, journal: { send: done, "send:2": saved } }),
  ).toBe("recheck");
  expect(operationState(true, { intent, journal: {} })).toBe("running");
});
