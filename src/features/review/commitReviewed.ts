import {
  forgetAccountSide,
  learnAccountSide,
  resolveOrCreateAccount,
  type LearnedSide,
} from "@/dao/accounts";
import { labelCardBill } from "@/dao/cards";
import { markCommitted, parsedFromMessage, setStatus } from "@/dao/rawMessages";
import { listAllowlist } from "@/dao/senderAllowlist";
import { createTransaction, deleteTransaction } from "@/dao/transactions";
import { autoLinkTransfer } from "@/dao/transfers";
import { accountSender, deriveBank } from "@/lib/account";
import type { RawMessage, TransactionInput } from "@/types";

export interface Committed {
  txId: string;
  newAccount: string | null;
  /** The account whose type this answer set; `undoReviewed` unsets it. */
  typed: LearnedSide | null;
}

/** Records a reviewed message as an AUTO transaction and links the two. */
export async function commitReviewed(
  message: RawMessage,
  input: TransactionInput
): Promise<Committed> {
  const parsed = parsedFromMessage(message);
  const last4 = parsed?.accountLast4 ?? null;

  // Attribute to an account (bank from sender + last4), creating it if new.
  let accountId: string | null = null;
  let newAccount: string | null = null;
  let typed: LearnedSide | null = null;
  if (last4) {
    const from = accountSender(message, parsed);
    const bank = deriveBank(from.sender, await listAllowlist(), from.channel);
    const { id, isNew } = await resolveOrCreateAccount(bank, last4);
    accountId = id;
    // Both answers to "was this on a credit card?" are kept, so each card
    // asks once. A message about a bank account never turns that account into a
    // card, which would move everything on it: its kind is the user's to set.
    const settled = parsed?.card === "unsure" || (parsed?.card === "card" && !!input.onCard);
    if (settled) typed = await learnAccountSide(id, !!input.onCard);
    if (isNew && !settled) newAccount = `${bank} ••${last4}`;
  }

  const txId = await createTransaction(
    { ...input, accountId },
    {
      source: "AUTO",
      rawMessageId: message.id,
      confidence: message.confidence,
      accountLast4: last4,
      ref: parsed?.ref ?? null,
    }
  );
  await markCommitted(message.id, txId);
  await autoLinkTransfer(txId, parsed);
  await labelCardBill(txId);
  return { txId, newAccount, typed };
}

/** Reverses `commitReviewed`: deletes the entry and puts the message back to PENDING. */
export async function undoReviewed(
  message: RawMessage,
  txId: string,
  typed: LearnedSide | null
): Promise<void> {
  await deleteTransaction(txId);
  if (typed) await forgetAccountSide(typed);
  await setStatus(
    message.id,
    "PENDING",
    parsedFromMessage(message),
    message.confidence,
    message.matchedRule
  );
}
