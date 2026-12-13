import { useState } from "react";
import { formatNative, type Deployment } from "@chain/config";
import { accountFor, operationId, parseAmount } from "@chain/session";
import {
  networkDetails,
  recipientAddress,
  sameAddress,
  requestState,
  creationId,
} from "@chain/browser";
import { useDemo } from "./hooks/use-demo";
import { PaymentsView, type Row } from "./components/payments-view";

export function App({ config }: { config: Deployment }) {
  const demo = useDemo(config);

  const [validation, setValidation] = useState("");
  const session = demo.session;
  const visitor = session ? accountFor(session).address : "";
  const network = networkDetails(config, visitor);
  const contacts = demo.contactAddresses.map((address) => ({ address }));
  const rows: Row[] = (demo.dashboard.data?.entries ?? []).map((entry) => {
    const isFromVisitor = sameAddress(entry.from, visitor);
    const counterparty = isFromVisitor ? entry.to : entry.from;
    const state = requestState(entry);
    const request = state !== null;
    return {
      id: entry.id,
      address: counterparty,
      amount: entry.amount.toString(),
      request,
      incoming: request ? isFromVisitor : !isFromVisitor,
      state: state ?? "Confirmed",
    };
  });
  if (!demo.loaded)
    return (
      <main className="p-8">
        <p role="status">Restoring your demo…</p>
      </main>
    );
  return (
    <PaymentsView
      network={network.label}
      implementation={network.id}
      nativeSymbol={network.symbol}
      ready={session?.ready ?? false}
      started={Boolean(session)}
      resetAvailable={demo.corrupt}
      address={visitor}
      balance={demo.dashboard.data?.balance.toString()}
      contacts={contacts}
      contactsLoading={demo.contacts.isFetching}
      contactsError={demo.contacts.isError}
      hasMoreContacts={demo.contacts.hasNextPage}
      onMoreContacts={() => {
        void demo.contacts.fetchNextPage();
      }}
      rows={rows}
      busy={demo.busy}
      readOnly={!demo.writer}
      message={demo.message}
      error={validation || demo.error}
      stale={demo.dashboard.isError}
      pending={Boolean(session?.intent)}
      unknown={demo.unknown}
      dismissible={demo.dismissible}
      saved={demo.saved}
      pendingRequestId={
        session?.intent &&
        ["approve", "decline"].includes(session.intent.action)
          ? session.intent.id
          : undefined
      }
      hasMore={Boolean(
        demo.dashboard.data && BigInt(rows.length) < demo.dashboard.data.count,
      )}
      faucetUrl={network.faucetUrl}
      fundingAmount={
        demo.funding.data
          ? formatNative(config, demo.funding.data.required)
          : undefined
      }
      fundingReceived={Boolean(
        demo.funding.data &&
        demo.funding.data.balance >= demo.funding.data.required,
      )}
      setupStarted={
        !session?.ready && Object.keys(session?.journal ?? {}).length > 0
      }
      onStart={() => {
        setValidation("");
        return demo.start();
      }}
      onSubmit={async (action, address, input) => {
        setValidation("");
        try {
          const amount = parseAmount(input);
          const recipient = recipientAddress(address);
          if (sameAddress(recipient, visitor))
            throw new Error("Choose someone other than yourself.");
          const operation = operationId();
          return await demo.act({
            action,
            recipient,
            amount: amount.toString(),
            id: creationId(visitor, operation),
            operation,
          });
        } catch (error) {
          setValidation(
            error instanceof Error ? error.message : "Check the form.",
          );
          return false;
        }
      }}
      onResolve={(id, action) => {
        setValidation("");
        const entry = demo.dashboard.data?.entries.find(
          (entry) => entry.id === id,
        );
        if (!entry || !session) return;
        if (!sameAddress(entry.to, visitor)) return;
        void demo.act({
          action,
          recipient: entry.from,
          amount: entry.amount.toString(),
          id,
          operation: operationId(),
        });
      }}
      onRetry={async () => (session?.intent ? demo.act(session.intent) : false)}
      onDismiss={demo.dismissFailed}
      onReset={() => {
        setValidation("");
        demo.reset();
      }}
      onRefresh={() => {
        void demo.refresh();
      }}
      onMore={demo.more}
      loadingMore={demo.loadingMore}
    />
  );
}
