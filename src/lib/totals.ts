import type { Transaction } from "@/types";

type NetFields = Pick<
  Transaction,
  "type" | "amount" | "myShare" | "excluded" | "reimbursement" | "onCard" | "transferPersonId"
>;

/**
 * What a transaction adds to the bank totals: money in is positive, spending
 * negative, 0 when it doesn't count. The same rule as `COUNTED` in dao/stats.ts,
 * so the Ledger's day totals add up to the month's.
 */
export function countedNet(t: NetFields): number {
  if (t.excluded || t.onCard || t.transferPersonId) return 0;
  if (t.reimbursement && !t.myShare) return 0;
  const mine = t.myShare ?? t.amount;
  return t.type === "CREDIT" ? mine : -mine;
}

/**
 * What an entry does to a card: a payment or refund is positive, a purchase
 * negative. Always the full amount, since that is what the bill asks for
 * whether or not the entry was split or excluded.
 */
export function cardNet(t: Pick<Transaction, "type" | "amount">): number {
  return t.type === "CREDIT" ? t.amount : -t.amount;
}
