import { nameKey } from "@/ingestion/selfTransfer";
import { toPaise, toRupees } from "./split";
import type { TxType } from "@/types";

/**
 * Money that goes back and forth with someone and should come out at zero.
 * A balance is what went out minus what came back: positive means they still
 * have some of my money, negative means I have some of theirs.
 */

/** Words banks print where a name would be ("NEFT TRANSFER", "ATM WITHDRAWAL"). */
const NOT_A_NAME = new Set(
  "TRANSFER PAYMENT PAYMENTS UPI NEFT IMPS RTGS NACH ECS EMI ATM CASH CARD CREDIT DEBIT BANK BILL CHEQUE WITHDRAWAL DEPOSIT MANDATE AUTOPAY REFUND CHARGES INTEREST SALARY PURCHASE ACCOUNT TRANSACTION RECHARGE REPAYMENT STANDING INSTRUCTION".split(" ")
);

/**
 * The name a payment can be recognised by, or null when it is too weak to go on:
 * a single word could be anyone, a bank's stock phrase is no one, and a UPI ID
 * printed as the name is matched as a UPI ID instead.
 */
export function payeeNameKey(name: string | null | undefined): string | null {
  if (name?.includes("@")) return null;
  const key = nameKey(name);
  const words = key.split(" ");
  if (words.length < 2 || words.some((w) => NOT_A_NAME.has(w))) return null;
  return words.some((w) => w.length > 2) ? key : null;
}

interface Movement {
  type: TxType;
  amount: number;
}

/** The balance after each entry; `entries` must be oldest first. */
export function runningBalances(entries: Movement[]): number[] {
  let paise = 0;
  return entries.map((e) => {
    paise += (e.type === "DEBIT" ? 1 : -1) * toPaise(e.amount);
    return toRupees(paise);
  });
}

export type BalanceState = "THEY_OWE" | "I_OWE" | "SETTLED";

export function balanceState(balance: number): BalanceState {
  const paise = toPaise(balance);
  return paise > 0 ? "THEY_OWE" : paise < 0 ? "I_OWE" : "SETTLED";
}

export const BALANCE_LABEL: Record<BalanceState, string> = {
  THEY_OWE: "To come back",
  I_OWE: "You owe",
  SETTLED: "Settled",
};
