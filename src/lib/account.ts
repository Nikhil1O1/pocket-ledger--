import type { AccountType, Channel, ParsedMessage, SenderAllowEntry } from "@/types";

export const ACCOUNT_TYPES: { value: AccountType; label: string }[] = [
  { value: "SAVINGS", label: "Savings" },
  { value: "CURRENT", label: "Current" },
  { value: "CREDIT_CARD", label: "Credit Card" },
  { value: "WALLET", label: "Wallet" },
  { value: "OTHER", label: "Other" },
];

export function accountTypeLabel(type: AccountType | null): string | null {
  if (!type) return null;
  return ACCOUNT_TYPES.find((t) => t.value === type)?.label ?? type;
}

/** Display name: user nickname if set, else "Bank ••1234". */
export function accountDisplayName(a: {
  bank: string;
  last4: string;
  label: string | null;
}): string {
  return a.label?.trim() || `${a.bank} ••${a.last4}`;
}

function globToRegex(pattern: string, anchored: boolean): RegExp {
  const src = pattern
    .trim()
    .split("*")
    .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(anchored ? `^${src}$` : src, "i");
}

/**
 * Resolves a human bank name from a message sender by matching the labels of
 * the allowlist entries for that channel (e.g. "*HDFCBK" → "HDFC Bank"; email
 * entries match the whole address). Email entries should carry the same label
 * as the bank's SMS entries so both channels land on one account. Falls back
 * to the longest uppercase token of the SMS sender (e.g. "VM-KOTAKB" →
 * "KOTAKB"), or the first label of the email domain ("alerts@yes.bank.in" →
 * "YES").
 */
export function deriveBank(
  sender: string,
  allow: SenderAllowEntry[],
  channel: Channel = "SMS"
): string {
  const email = channel === "EMAIL";
  for (const e of allow) {
    if ((e.channel ?? "SMS") !== channel) continue;
    if (e.label?.trim() && globToRegex(e.pattern, email).test(sender.trim())) {
      return e.label.trim();
    }
  }
  if (email) {
    // First label of the domain: "yes.bank.in" → "YES", not the generic "BANK".
    const label = sender.trim().split("@").pop()?.split(".")[0];
    if (label) return label.toUpperCase();
  }
  const tokens = sender.toUpperCase().match(/[A-Z]{3,}/g);
  if (tokens?.length) return tokens.reduce((a, b) => (b.length >= a.length ? b : a));
  return sender;
}

/** The sender whose bank the message's account belongs to. */
export function accountSender(
  message: { channel: Channel; sender: string },
  parsed: Pick<ParsedMessage, "accountFrom"> | null
): { channel: Channel; sender: string } {
  return parsed?.accountFrom ?? message;
}

type TypedAccount = { type: AccountType | null } | null;

/** The side after picking an account: its type settles it, else it stays as it was. */
export function sideForAccount(account: TypedAccount, onCard: boolean): boolean {
  return account?.type ? account.type === "CREDIT_CARD" : onCard;
}

/** Whether the user has to say if an entry was on a credit card. */
export function asksForSide(account: TypedAccount): boolean {
  return !account?.type;
}

export function sideLabel(onCard: boolean): string {
  return onCard ? "Credit card" : "Bank account";
}
