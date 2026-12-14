/** The spec uses whole credits. Never parse user amounts through Number. */
export function parseAmount(input: string) {
  if (!/^[1-9]\d{0,6}$/.test(input) || BigInt(input) > 1_000_000n)
    throw new Error("Enter a whole amount from 1 to 1,000,000.");
  return BigInt(input);
}
