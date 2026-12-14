import type { Deployment } from "../src/chain/config";
import { readContacts } from "../src/chain/payments";
import type { Session } from "../src/chain/session";

export async function hasContact(
  c: Deployment,
  user: Session,
  address: string,
) {
  let cursor = 0n;
  for (;;) {
    const { addresses, next } = await readContacts(c, user, cursor);
    if (addresses.includes(address)) return true;
    if (next === undefined) return false;
    if (next <= cursor)
      throw new Error("The directory cursor did not advance.");
    cursor = next;
  }
}
