import type { AccountType, CardSignal } from "@/types";

/**
 * Tells a credit-card message from a bank one. Home counts a card's money when
 * the bill is paid, so card messages have to stay out of the bank totals.
 *
 * Pure: the DB layer (`cardSide.ts`) looks up the account, this decides.
 */

/** Rules that only ever match credit-card messages. */
export const CARD_RULE_IDS: readonly string[] = [
  "hdfc-cc-payment-received-v1",
  "hdfc-cc-refund-v1",
  "email-hdfc-cc-spend-v1",
  "email-hdfc-cc-spend-old-v1",
  "icici-card-spent-v1",
  "icici-cc-payment-received-v1",
  "email-icici-cc-spend-v1",
  "email-icici-cc-reversal-v1",
  "email-icici-cc-payment-v1",
  "sbi-credit-card-spend-v1",
  "sbi-credit-card-payment-v1",
  "axis-cc-spend-v1",
  "axis-cc-spend-alt-v1",
  "kotak-card-spend-v1",
  "onecard-booking-transaction-v1",
  "onecard-fuel-v1",
  "onecard-spent-v1",
  "bob-card-spend-v1",
  "bob-card-spend-alt-v1",
  "slice-cc-spent-v1",
  "email-slice-cc-spend-v1",
  "email-slice-cc-repayment-v1",
  "email-yes-cc-spend-v1",
  "idfcfirst-card-spend-v1",
  "jupiter-card-spend-v1",
  "utkarsh-supercard-upi-spend-v1",
  "utkarsh-supercard-spend-v1",
  "utkarsh-supercard-upi-payment-v1",
  "cred-payment-v1",
];

/** Rules that match debit and credit cards alike; the message's words decide. */
export const MIXED_RULE_IDS: readonly string[] = [
  "hdfc-card-spent-v1",
  "hdfc-card-spent-v2",
  "hdfc-card-nootp-v1",
  "email-hdfc-card-no-otp-v1",
  "au-card-spend-v1",
  "indusind-card-spend-v1",
  "federal-card-spend-v1",
  "federal-card-spend-rupee-v1",
  "federal-card-spend-scapia-v1",
  "federal-emandate-payment-v1",
  "pnb-card-spend-v2",
  "southindian-card-spend-v1",
  "yesbank-card-spend-rcs-v1",
];

/** Bank rules that also match a card: the text has to say that one paid. */
export const BANK_OR_CARD_RULE_IDS: readonly string[] = ["icici-autopay-debit-v1"];

/** Card credits that are money back from a shop, not a bill payment. */
export const CARD_REFUND_RULE_IDS: readonly string[] = [
  "hdfc-cc-refund-v1",
  "email-icici-cc-reversal-v1",
];

const CARD_RULES = new Set(CARD_RULE_IDS);
const MIXED_RULES = new Set(MIXED_RULE_IDS);
const BANK_OR_CARD_RULES = new Set(BANK_OR_CARD_RULE_IDS);
const REFUND_RULES = new Set(CARD_REFUND_RULE_IDS);

export const isCardRefundRule = (ruleId: string | null): boolean =>
  !!ruleId && REFUND_RULES.has(ruleId);

/** Built-in rule ids end in a version ("-v1"); a user's own rules don't. */
const BUILT_IN_RULE = /-v\d+$/;
const GENERIC_RULE_ID = "upi-generic-v1";

// "Avl limit" is no help: Federal's debit card alerts say it too. The banks'
// block codes are: "SMS BLOCK CC 1234", "SMS BLKCC 1234".
const CREDIT_CARD = /\bcredit\s+card\b|\bbl(?:oc)?k\s?cc\b/i;
const DEBIT_CARD = /\bdebit\s+card\b|\bbl(?:oc)?k\s?dc\b/i;

// "debited from ICICI Bank Credit Card XX7777", not "… for Credit Card bill".
const PAID_BY_CREDIT_CARD =
  /\b(?:from|on|using|via)\s+(?:(?!towards\b|for\b|to\b)[\w.'-]+\s+){0,5}credit\s+card\b/i;

// Money leaving a bank account: "debited from A/c XX1234", "A/c XX1234 debited".
// "Credit Card A/c", "Credit Card XX4321 account": the card's own, so not one.
const ACCOUNT = "(?:a\\/c|acct?|account)\\b";
const PAID_FROM_ACCOUNT = new RegExp(
  `\\b(?:debited|deducted|sent|paid|transferred|withdrawn)\\b[\\s\\S]{0,40}?\\bfrom\\s+(?:(?!card\\b|to\\b)[\\w.'-]+\\s+){0,5}${ACCOUNT}` +
    `|(?<!\\bcard(?:['’]s)?\\s+(?:(?:ending|no\\.?|number|with|in)\\s+)*(?:\\(?[x*]*\\d+\\)?\\s+)?)\\b${ACCOUNT}[\\s\\S]{0,30}?\\bdebited\\b`,
  "i"
);

// A card that paid ("on your HDFC Bank Card", "Card x4321"), not a shop's name.
const CARD_USED =
  /\b(?:on|using|via|with|from)\s+(?:(?!to\b|at\b)[\w.'-]+\s+){0,5}card\b|\bcard\s+(?:(?:no\.?|number|ending|with|in)\s+)*[x*]*\d{2,}/i;

/**
 * - `card`: a rule that only matches credit cards, or a shared rule whose text
 *   says "credit card".
 * - `unsure`: a mixed rule whose text doesn't say, or a message read by the
 *   generic fallback or a user's own rule that is about a card.
 * - `bank`: everything else, including "debited from A/c … towards credit card".
 */
export function cardSignal(ruleId: string | null, body: string): CardSignal {
  if (ruleId && CARD_RULES.has(ruleId)) return "card";
  const credit = CREDIT_CARD.test(body);
  const debit = DEBIT_CARD.test(body);
  if (ruleId && MIXED_RULES.has(ruleId)) {
    if (credit === debit) return "unsure";
    return credit ? "card" : "bank";
  }
  if (ruleId && BANK_OR_CARD_RULES.has(ruleId)) {
    if (PAID_BY_CREDIT_CARD.test(body)) return "card";
    return !debit && !PAID_FROM_ACCOUNT.test(body) && CARD_USED.test(body) ? "unsure" : "bank";
  }
  const loose = !ruleId || ruleId === GENERIC_RULE_ID || !BUILT_IN_RULE.test(ruleId);
  if (!loose || debit || PAID_FROM_ACCOUNT.test(body)) return "bank";
  return credit || CARD_USED.test(body) ? "unsure" : "bank";
}

/**
 * Whether an entry belongs on the card side, or null when only the user can
 * say. An account typed Credit Card always wins, so everything on that account
 * stays together.
 */
export function resolveOnCard(
  signal: CardSignal,
  accountType: AccountType | null
): boolean | null {
  if (accountType === "CREDIT_CARD" || signal === "card") return true;
  if (signal === "bank") return false;
  return accountType === null ? null : false;
}

/** Payees that mean "paying a credit card bill" on a bank debit. */
const BILL_PAYEE = /\bcred\b|\bcredit\s+card\b|\bcard\s+bill\b|\bcc\s+(?:bill|payment)\b/i;
const CRED_VPA = /^cred(?:\.?club)?@/i;

/** True when a bank debit's payee or UPI ID is a credit card bill (CRED included). */
export function isCardBillPayee(
  payee: string | null | undefined,
  upiId?: string | null
): boolean {
  return (!!payee && BILL_PAYEE.test(payee)) || (!!upiId && CRED_VPA.test(upiId));
}
