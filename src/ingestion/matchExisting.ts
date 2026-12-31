import type { CardSignal, Channel, ParsedMessage, TxType } from "@/types";

/**
 * Cross-channel dedup. The same payment can now arrive as a bank SMS (over
 * ₹500) and a bank email (minutes later). Before a parsed message is staged,
 * it is compared with recent AUTO transactions and PENDING messages; a match
 * makes it a DUPLICATE instead of a second ledger row.
 *
 * Rules:
 *  - **Same reference** (UPI RRN, UTR, transaction id) + amount + type → the
 *    same payment, whatever the channel or sender.
 *  - **Without a reference:**
 *    - SMS ↔ email merge within 30 min.
 *    - Two emails never merge: only the paying bank emails, once per payment.
 *    - Two SMS merge only from *different* senders within 90 s (the bank's SMS
 *      plus a UPI app's SMS). A second identical SMS from the same sender is a
 *      second payment.
 *  - **A payment received by a credit card** is reported by the bank's SMS, its
 *    email and CRED, hours or days apart. Different senders with the same amount
 *    and the same card within 3 days merge; if a message doesn't name the card,
 *    the user decides. It never merges with money received by a bank account,
 *    nor a refund with a payment.
 *
 * Pure: the DB layer (`dao/matchCandidates`) loads the candidates, this
 * decides. See plan/features/email-phase1.md §3.5.
 */

/** A ref this short is too likely to collide to count as proof. */
const MIN_REF_LENGTH = 6;
/** Same ref + amount + type within this window is the same payment. */
export const REF_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
/** SMS ↔ SMS / notification: they arrive within seconds of the payment. */
export const FAST_WINDOW_MS = 90 * 1000;
/** Emails can trail the payment by many minutes. */
export const EMAIL_WINDOW_MS = 30 * 60 * 1000;
/** A card's "payment received" by SMS, by email and from CRED. */
export const CARD_PAYMENT_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
/** The widest window any check uses (what the DB layer must load). */
export const MAX_WINDOW_MS = Math.max(REF_WINDOW_MS, CARD_PAYMENT_WINDOW_MS);

/** A message already attached to a candidate. */
export interface SeenMessage {
  channel: Channel;
  sender: string;
}

export interface MatchSubject {
  channel: Channel;
  sender: string;
  amount: number;
  type: TxType;
  /** Best payment time: the parsed body time, else when it arrived. */
  time: number;
  last4: string | null;
  ref: string | null;
  upiId: string | null;
  merchantNorm: string | null;
  /** Credit card or bank side; null when unknown. */
  card: CardSignal | null;
  /** Card credits: money back from a shop, not a bill payment. */
  refund?: boolean;
}

export interface MatchCandidate {
  kind: "tx" | "msg";
  id: string;
  amount: number;
  type: TxType;
  time: number;
  /** Channel of the message the candidate's time came from. */
  channel: Channel;
  last4: string | null;
  ref: string | null;
  upiId: string | null;
  merchantNorm: string | null;
  card: CardSignal | null;
  refund?: boolean;
  /** Every message already linked to the candidate (its primary included). */
  seen: SeenMessage[];
}

export type MatchDecision =
  | { kind: "none" }
  | { kind: "tx" | "msg"; id: string; by: "ref" | "fuzzy" }
  | { kind: "ambiguous"; ids: string[] };

/** "UPI Ref: 1234-5678" and "12345678" compare equal; short refs don't count. */
export function normalizeRef(ref: string | null | undefined): string | null {
  if (!ref) return null;
  const n = ref.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return n.length >= MIN_REF_LENGTH ? n : null;
}

export function windowFor(a: Channel, b: Channel): number {
  return a === "EMAIL" || b === "EMAIL" ? EMAIL_WINDOW_MS : FAST_WINDOW_MS;
}

const sameAmount = (a: number, b: number) => Math.abs(a - b) < 0.005;
const bothSet = <T>(a: T | null, b: T | null): boolean => a != null && b != null;

function sameRefs(s: MatchSubject, c: MatchCandidate): boolean {
  const a = normalizeRef(s.ref);
  return a != null && a === normalizeRef(c.ref);
}

/** Two different refs mean two different payments. */
function refsConflict(s: MatchSubject, c: MatchCandidate): boolean {
  const a = normalizeRef(s.ref);
  const b = normalizeRef(c.ref);
  return a != null && b != null && a !== b;
}

function payeeMatches(s: MatchSubject, c: MatchCandidate): boolean {
  if (bothSet(s.upiId, c.upiId)) return s.upiId === c.upiId;
  if (bothSet(s.merchantNorm, c.merchantNorm)) return s.merchantNorm === c.merchantNorm;
  return false;
}

/**
 * Identity of a sender. SMS headers vary by route ("VM-HDFCBK",
 * "JM-HDFCBK-S"), so the route prefix and the trailing type letter are
 * dropped. Email addresses compare case-insensitively.
 */
export function senderKey(channel: Channel, sender: string): string {
  const s = sender.trim().toUpperCase();
  if (channel !== "SMS") return `${channel}:${s}`;
  return `SMS:${s.replace(/^[A-Z0-9]{2}-/, "").replace(/-[A-Z]$/, "")}`;
}

/**
 * Whether the candidate already has the message the subject would be. An
 * email: any email (one email per payment). An SMS/notification: one from the
 * same sender (the bank and a UPI app may both text about one payment).
 */
function alreadyCovered(s: MatchSubject, c: MatchCandidate): boolean {
  if (s.channel === "EMAIL") return c.seen.some((m) => m.channel === "EMAIL");
  const key = senderKey(s.channel, s.sender);
  return c.seen.some((m) => senderKey(m.channel, m.sender) === key);
}

/** A payment or refund on a credit card. */
const isCardCredit = (m: MatchSubject | MatchCandidate): boolean =>
  m.type === "CREDIT" && m.card === "card";

/**
 * Money received by a card and money received by a bank account are never the
 * same event. Debits aren't compared this way: a payment gateway's SMS reads
 * like a bank one, yet can be the same purchase as the card's alert.
 */
function creditSidesConflict(s: MatchSubject, c: MatchCandidate): boolean {
  if (s.type !== "CREDIT" || !bothSet(s.card, c.card)) return false;
  return (s.card === "card" && c.card === "bank") || (s.card === "bank" && c.card === "card");
}

function fuzzyEligible(s: MatchSubject, c: MatchCandidate): boolean {
  if (!sameAmount(s.amount, c.amount) || s.type !== c.type) return false;
  if (creditSidesConflict(s, c)) return false;
  // Two card credits have their own check, which wants the card's digits.
  if (isCardCredit(s) && isCardCredit(c)) return false;
  if (Math.abs(s.time - c.time) > windowFor(s.channel, c.channel)) return false;
  // Different accounts are different payments; a missing last4 is unknown.
  if (bothSet(s.last4, c.last4) && s.last4 !== c.last4) return false;
  if (refsConflict(s, c)) return false;
  // Masked/aggregator VPAs are already null, so two real VPAs differing is real.
  if (bothSet(s.upiId, c.upiId) && s.upiId !== c.upiId) return false;
  // A second identical email, or a second identical SMS from the same sender,
  // is a second payment (two ₹20 teas, 10 min apart), never merged on looks.
  if (alreadyCovered(s, c)) return false;
  return true;
}

/** The same card payment reported by another sender, up to 3 days apart. */
function cardPaymentEligible(s: MatchSubject, c: MatchCandidate): boolean {
  if (!isCardCredit(s) || !isCardCredit(c) || !sameAmount(s.amount, c.amount)) return false;
  if (!!s.refund !== !!c.refund) return false;
  if (Math.abs(s.time - c.time) > CARD_PAYMENT_WINDOW_MS) return false;
  if (bothSet(s.last4, c.last4) && s.last4 !== c.last4) return false;
  if (refsConflict(s, c)) return false;
  // Two reports from one sender are two payments, whatever the channel.
  const key = senderKey(s.channel, s.sender);
  return !c.seen.some((m) => senderKey(m.channel, m.sender) === key);
}

const byCloseness = (s: MatchSubject) => (a: MatchCandidate, b: MatchCandidate) =>
  Math.abs(a.time - s.time) - Math.abs(b.time - s.time);

export function decideMatch(
  subject: MatchSubject,
  candidates: MatchCandidate[]
): MatchDecision {
  // 1. Same reference → certain, even across days. A committed transaction
  //    wins over a pending message.
  const refHits = candidates
    .filter(
      (c) =>
        sameRefs(subject, c) &&
        sameAmount(subject.amount, c.amount) &&
        subject.type === c.type &&
        Math.abs(subject.time - c.time) <= REF_WINDOW_MS
    )
    .sort((a, b) =>
      a.kind === b.kind ? byCloseness(subject)(a, b) : a.kind === "tx" ? -1 : 1
    );
  if (refHits.length) {
    return { kind: refHits[0].kind, id: refHits[0].id, by: "ref" };
  }

  // 2. A card credit against other card credits.
  const cardPayment = decideCardPayment(subject, candidates);
  if (cardPayment.kind !== "none") return cardPayment;

  // 3. Fuzzy: amount + type + time window + compatible account/ref/payee.
  const fuzzy = candidates.filter((c) => fuzzyEligible(subject, c));
  if (fuzzy.length === 0) return { kind: "none" };
  if (fuzzy.length === 1) return { kind: fuzzy[0].kind, id: fuzzy[0].id, by: "fuzzy" };

  // 4. Several: prefer a confirmed same account, then the same payee.
  const score = (c: MatchCandidate) =>
    (bothSet(subject.last4, c.last4) ? 2 : 0) + (payeeMatches(subject, c) ? 1 : 0);
  const best = Math.max(...fuzzy.map(score));
  const top = fuzzy.filter((c) => score(c) === best);
  if (top.length === 1) return { kind: top[0].kind, id: top[0].id, by: "fuzzy" };
  return { kind: "ambiguous", ids: top.sort(byCloseness(subject)).map((c) => c.id) };
}

/**
 * The same card payment or refund, seconds or days apart. Digits that agree
 * settle it (the closest one, if the card was paid twice); a missing card
 * number on either side leaves it to the user.
 */
function decideCardPayment(subject: MatchSubject, candidates: MatchCandidate[]): MatchDecision {
  const same = candidates
    .filter((c) => cardPaymentEligible(subject, c))
    .sort(byCloseness(subject));
  const sure = same.find((c) => bothSet(subject.last4, c.last4));
  if (sure) return { kind: sure.kind, id: sure.id, by: "fuzzy" };
  if (same.length) return { kind: "ambiguous", ids: same.map((c) => c.id) };
  return { kind: "none" };
}

/**
 * Merges a duplicate's parsed fields into the primary's, filling only what the
 * primary lacks (an SMS with no payee picks up the email's). Amount and type
 * are equal by construction. A UPI ID travels with its class, a merchant with
 * its routing key, a card number with its sender. A message that is certainly a
 * credit card's settles one that wasn't, and one that may be a card's raises the
 * question for a primary that names no account. Returns null when nothing changed.
 */
export function fillParsedGaps(
  primary: ParsedMessage,
  extra: ParsedMessage,
  extraFrom?: { channel: Channel; sender: string }
): ParsedMessage | null {
  const out: ParsedMessage = { ...primary };
  let changed = false;
  if (!out.merchant && extra.merchant) {
    out.merchant = extra.merchant;
    out.merchantNorm = extra.merchantNorm;
    changed = true;
  }
  if (!out.upiId && extra.upiId) {
    out.upiId = extra.upiId;
    out.upiClass = extra.upiClass;
    changed = true;
  }
  if (extra.card === "card" && out.card !== "card") {
    out.card = "card";
    changed = true;
  } else if (extra.card === "unsure" && (out.card ?? "bank") === "bank" && !out.accountLast4) {
    out.card = "unsure";
    changed = true;
  }
  if (!out.accountLast4 && extra.accountLast4 && extraFrom) {
    out.accountFrom = extra.accountFrom ?? { channel: extraFrom.channel, sender: extraFrom.sender };
  }
  for (const key of ["accountLast4", "ref", "occurredAt"] as const) {
    if (out[key] == null && extra[key] != null) {
      (out as unknown as Record<string, unknown>)[key] = extra[key];
      changed = true;
    }
  }
  return changed ? out : null;
}
