import type { Ref } from "react";
import { RefreshCwIcon } from "lucide-react";
import type { Operation } from "../lib/operation";
import { CopyAddress } from "./address";
import { Button } from "./ui/button";
import { Alert, AlertDescription, AlertTitle } from "./ui/alert";

export interface SavedPayment {
  action: "send" | "request" | "approve" | "decline";
  amount: string;
  recipient: string;
  id: string;
}

function paymentLabel({ action, amount }: SavedPayment) {
  switch (action) {
    case "send":
      return `Send ${amount} credits to`;
    case "request":
      return `Request ${amount} credits from`;
    case "approve":
      return `Approve the request for ${amount} credits from`;
    case "decline":
      return `Decline the request for ${amount} credits from`;
  }
}

export interface FeedbackProps {
  saved?: SavedPayment;
  retryRef?: Ref<HTMLButtonElement>;
  statusRef?: Ref<HTMLParagraphElement>;
  /** Progress text. Shown while `busy`, and after it when the caller sets it. */
  message: string;
  busy: boolean;
  error: string;
  operation: Operation;
  unavailable?: boolean;
  stale?: boolean;
  readOnly?: boolean;
  /** Show the stale and read-only notices here. One place on the page shows them. */
  notices?: boolean;
  onRetry: () => void;
  onDismiss: () => void;
}

/** Progress, notices, errors, and the recovery actions for one place in the view. */
export function Feedback(props: FeedbackProps) {
  const { operation } = props;
  const pending = operation !== "idle" && operation !== "running";
  const problem =
    props.error ||
    (!pending
      ? ""
      : props.readOnly
        ? "Resolve the last operation in the tab that owns this demo."
        : operation === "verify"
          ? "The transaction was confirmed. Recheck its effect before continuing."
          : operation === "recheck"
            ? "Recheck your saved operation to continue."
            : "Your last operation failed. Retry it, or dismiss it to continue.");
  const notices = props.notices ?? true;
  const stale = notices && props.stale;
  const readOnlyNotice = notices && props.readOnly;
  const visible = Boolean(props.message || stale || readOnlyNotice || problem);
  return (
    // The status line stays mounted, so that screen readers announce each change.
    <div
      className={
        visible ? "flex min-w-0 flex-col gap-3 wrap-anywhere" : "contents"
      }
    >
      <p
        role="status"
        ref={props.statusRef}
        tabIndex={props.statusRef ? -1 : undefined}
        className={
          props.message
            ? "text-base text-muted-foreground sm:text-sm"
            : "sr-only"
        }
      >
        {props.message && props.busy ? (
          <RefreshCwIcon
            aria-hidden="true"
            className="mr-2 inline size-4 motion-safe:animate-spin"
          />
        ) : null}
        {props.message}
      </p>
      {/* Notices also live in a region that is always mounted. */}
      {notices ? (
        <div
          role="status"
          className={
            stale || readOnlyNotice ? "flex flex-col gap-3" : "sr-only"
          }
        >
          {stale ? (
            <Alert role="none">
              <AlertTitle>
                {props.unavailable
                  ? "Balance unavailable"
                  : "Balance may be out of date"}
              </AlertTitle>
              <AlertDescription>
                The latest read failed.{" "}
                {!props.unavailable && "Your previous balance is retained."}
                Refresh to check again.
              </AlertDescription>
            </Alert>
          ) : null}
          {readOnlyNotice ? (
            <Alert role="none">
              <AlertTitle>Read-only tab</AlertTitle>
              <AlertDescription>
                Another tab owns this demo, or browser locking is unavailable.
                Close the other tab and reload to make payments here.
              </AlertDescription>
            </Alert>
          ) : null}
        </div>
      ) : null}
      {problem && !notices && !pending ? (
        <p role="alert" className="text-base text-destructive sm:text-sm">
          {problem}
        </p>
      ) : problem ? (
        <Alert variant="destructive">
          <AlertTitle>
            {operation === "recheck"
              ? "Outcome unknown"
              : operation === "verify"
                ? "Verification needed"
                : "A step needs attention"}
          </AlertTitle>
          <AlertDescription>{problem}</AlertDescription>
        </Alert>
      ) : null}
      {operation !== "idle" && props.saved ? (
        <div className="flex min-w-0 flex-col items-start gap-2 text-sm">
          <p>{paymentLabel(props.saved)}</p>
          <CopyAddress address={props.saved.recipient} format="full" />
        </div>
      ) : null}
      {pending && !props.busy ? (
        <div className="flex flex-wrap gap-3">
          <Button
            ref={props.retryRef}
            className="h-auto whitespace-normal"
            type="button"
            variant="secondary"
            disabled={props.readOnly}
            onClick={props.onRetry}
          >
            {operation !== "failed" ? "Recheck original operation" : "Retry"}
          </Button>
          {operation === "failed" ? (
            <Button
              className="h-auto whitespace-normal"
              type="button"
              variant="ghost"
              disabled={props.readOnly}
              onClick={props.onDismiss}
            >
              Dismiss failed operation
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
