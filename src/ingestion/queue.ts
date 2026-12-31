import { learnAccountSide } from "@/dao/accounts";
import { loadMatchCandidates } from "@/dao/matchCandidates";
import { getDefaultProfile } from "@/dao/profiles";
import {
  existsByHash,
  getByStatus,
  getRawMessage,
  insertRawMessage,
  markDuplicate,
  parsedFromMessage,
  resetForReprocess,
  setStatus,
} from "@/dao/rawMessages";
import { listAllowlist } from "@/dao/senderAllowlist";
import { fillTransactionGaps, reopenAutoAdded } from "@/dao/transactions";
import { autoLinkTransfer } from "@/dao/transfers";
import { resolveOccurredAt } from "@/lib/date";
import { accountIdFor, autoCommitParsed, noteFor } from "./autoCommit";
import { isAutoCommittable } from "./autoCommitRules";
import { onCardFor, withKnownSide } from "./cardSide";
import { isCardRefundRule } from "./cardSignal";
import { categorize, type CategorizeResult } from "./categorizer";
import { channelOfSource } from "./channel";
import { isNeedApprovalEnabled } from "./config";
import { scoreConfidence } from "./confidence";
import { computeHash } from "./dedup";
import { decideMatch, fillParsedGaps } from "./matchExisting";
import { parseMessage } from "./parser";
import { prefilterMessage } from "./prefilter";
import { getActiveCompiledRules, type CompiledRule } from "./ruleEngine";
import { getOwnName, isSelfTransfer } from "./selfTransfer";
import type { IncomingMessage } from "./types";
import type { Channel, IngestionSourceId, ParsedMessage, RawMessage, SenderAllowEntry } from "@/types";

/**
 * Source-agnostic pipeline. Per message: hash dedup → prefilter → parse →
 * duplicate match → stage. A message another one already covers (the same
 * payment by SMS and email) becomes DUPLICATE and fills the other's gaps.
 * Everything else is staged as PENDING; when "Need approval" is OFF, a message
 * carrying all required fields (see isAutoCommittable) is then committed
 * straight to the ledger. Ambiguous matches, card messages that don't say
 * credit or debit, and commit failures stay PENDING for the Review Popup.
 */

/** The fields of a message the pipeline reads, stored or incoming. */
interface PipelineMessage {
  id: string;
  source: IngestionSourceId;
  channel: Channel;
  sender: string;
  subject: string | null;
  body: string;
  receivedAt: number;
}

interface PipelineContext {
  allow: SenderAllowEntry[];
  rules: CompiledRule[];
  /** Default profile when auto-commit is possible (approval off), else null. */
  autoCommitProfileId: string | null;
  /** The user's own name: a message naming them always goes to review. */
  ownName: string | null;
}

interface Parsed {
  parsed: ParsedMessage;
  ruleId: string | null;
  cat: CategorizeResult;
  confidence: number;
}

type Outcome =
  | { status: "IGNORED" }
  | (Parsed & { status: "PENDING"; mayAutoCommit: boolean })
  | (Parsed & { status: "DUPLICATE"; transactionId: string | null; duplicateOf: string | null });

async function loadContext(allowAutoCommit: boolean): Promise<PipelineContext> {
  const allow = await listAllowlist();
  const rules = await getActiveCompiledRules();
  let autoCommitProfileId: string | null = null;
  // Only resolve a target profile when auto-commit is actually possible.
  if (allowAutoCommit && !(await isNeedApprovalEnabled())) {
    autoCommitProfileId = (await getDefaultProfile())?.id ?? null;
  }
  return { allow, rules, autoCommitProfileId, ownName: await getOwnName() };
}

/**
 * Complete enough to auto-commit, and not a likely transfer between the user's
 * own accounts: those always reach review so the user decides.
 */
function mayAutoCommit(parsed: ParsedMessage, ctx: PipelineContext): boolean {
  return isAutoCommittable(parsed) && !isSelfTransfer(parsed, ctx.ownName);
}

async function parseAndScore(
  m: PipelineMessage,
  rules: CompiledRule[],
  allowFallback?: boolean
): Promise<Parsed> {
  const { parsed, ruleId } = parseMessage(m.sender, m.body, rules, {
    channel: m.channel,
    receivedAt: m.receivedAt,
    allowFallback,
  });
  const cat = await categorize(await withKnownSide(m, parsed));
  return { parsed, ruleId, cat, confidence: scoreConfidence(parsed, cat) };
}

/** Decides what becomes of one message. Reads the DB, writes nothing. */
async function classify(m: PipelineMessage, ctx: PipelineContext): Promise<Outcome> {
  if (!prefilterMessage(m, ctx.allow)) return { status: "IGNORED" };
  const p = await parseAndScore(m, ctx.rules);
  const { parsed } = p;

  // An email no rule recognised is noise from an alert sender (statements,
  // notices), not a review card. It stays visible under Ignored messages.
  if (m.channel === "EMAIL" && parsed.amount == null) return { status: "IGNORED" };

  if (parsed.amount != null && parsed.type != null) {
    const subject = {
      channel: m.channel,
      sender: m.sender,
      amount: parsed.amount,
      type: parsed.type,
      time: resolveOccurredAt(parsed.occurredAt, m.receivedAt),
      last4: parsed.accountLast4,
      ref: parsed.ref,
      upiId: parsed.upiId,
      merchantNorm: parsed.merchantNorm,
      card: parsed.card ?? null,
      refund: isCardRefundRule(p.ruleId),
    };
    const decision = decideMatch(subject, await loadMatchCandidates(subject, m.id));
    switch (decision.kind) {
      case "tx":
        return { ...p, status: "DUPLICATE", transactionId: decision.id, duplicateOf: null };
      case "msg":
        return { ...p, status: "DUPLICATE", transactionId: null, duplicateOf: decision.id };
      case "ambiguous":
        // Might be a duplicate: the user decides, nothing auto-commits.
        return { ...p, status: "PENDING", mayAutoCommit: false };
    }
  }
  return { ...p, status: "PENDING", mayAutoCommit: true };
}

/**
 * Side effects of a DUPLICATE: fill the committed transaction's empty fields,
 * or merge into the pending primary (which may now be complete enough to
 * auto-commit). Returns whether a committed payment went back to review.
 */
async function absorbDuplicate(
  m: PipelineMessage,
  o: Extract<Outcome, { status: "DUPLICATE" }>,
  ctx: PipelineContext
): Promise<boolean> {
  if (o.transactionId) {
    const onCard = await onCardFor(m, o.parsed);
    // Added by itself from a message that names no card, and now only the user
    // can say whether it was a credit card's.
    if (onCard === null && ctx.autoCommitProfileId && (await reopen(o.transactionId, m, o.parsed))) {
      return true;
    }
    await fillTransactionGaps(o.transactionId, {
      ref: o.parsed.ref,
      accountLast4: o.parsed.accountLast4,
      note: noteFor(o.parsed, o.cat),
      onCard: onCard === true,
      resolveAccountId: async () => {
        const accountId = await accountIdFor(m.channel, m.sender, o.parsed.accountLast4);
        if (accountId && onCard) await learnAccountSide(accountId, true);
        return accountId;
      },
    });
    await autoLinkTransfer(o.transactionId, o.parsed);
    return false;
  }
  if (!o.duplicateOf) return false;
  const primary = await getRawMessage(o.duplicateOf);
  const primaryParsed = primary ? parsedFromMessage(primary) : null;
  if (!primary || primary.status !== "PENDING" || !primaryParsed) return false;
  const merged = fillParsedGaps(primaryParsed, o.parsed, m);
  if (!merged) return false;
  const cat = await categorize(await withKnownSide(primary, merged));
  const confidence = scoreConfidence(merged, cat);
  await setStatus(primary.id, "PENDING", merged, confidence, primary.matchedRule);
  if (ctx.autoCommitProfileId && mayAutoCommit(merged, ctx)) {
    await tryAutoCommit(primary, merged, cat, confidence, ctx.autoCommitProfileId);
  }
  return false;
}

/**
 * Takes an entry that was added by itself back to review, its message now
 * carrying the card question. False, with nothing changed, once the user has
 * touched the entry: it then moves with its account when that gets a type.
 */
async function reopen(
  transactionId: string,
  m: PipelineMessage,
  extra: ParsedMessage
): Promise<boolean> {
  const messageId = await reopenAutoAdded(transactionId);
  const primary = messageId ? await getRawMessage(messageId) : null;
  const parsed = primary ? parsedFromMessage(primary) : null;
  if (!primary || !parsed) return false;
  const merged = fillParsedGaps(parsed, extra, m) ?? parsed;
  await setStatus(primary.id, "PENDING", merged, primary.confidence, primary.matchedRule);
  return true;
}

/** Commits a message whose side is known. False leaves it for review. */
async function tryAutoCommit(
  m: Pick<PipelineMessage, "id" | "channel" | "sender" | "receivedAt">,
  parsed: ParsedMessage,
  cat: CategorizeResult,
  confidence: number,
  profileId: string
): Promise<boolean> {
  try {
    const onCard = await onCardFor(m, parsed);
    if (onCard === null) return false;
    await autoCommitParsed(
      { id: m.id, channel: m.channel, sender: m.sender, receivedAt: m.receivedAt, confidence },
      parsed,
      cat,
      profileId,
      onCard
    );
    return true;
  } catch (e) {
    console.warn(`[ingestion] auto-commit failed for ${m.id}`, e);
    return false;
  }
}

const fromIncoming = (msg: IncomingMessage): PipelineMessage => ({
  id: msg.id,
  source: msg.source,
  channel: channelOfSource(msg.source),
  sender: msg.sender,
  subject: msg.subject ?? null,
  body: msg.body,
  receivedAt: msg.receivedAt,
});

/** Runs incoming messages through the pipeline. Returns how many are left PENDING. */
export async function processBatch(messages: IncomingMessage[]): Promise<number> {
  if (messages.length === 0) return 0;
  const ctx = await loadContext(true);
  let pending = 0;

  for (const msg of messages) {
    const m = fromIncoming(msg);
    // The subject is part of an email's identity (same body, different alert).
    const hash = computeHash(m.sender, m.subject ? `${m.subject}\n${m.body}` : m.body, m.receivedAt);
    if (await existsByHash(hash)) continue; // message-level dedup

    const o = await classify(m, ctx);
    const base = { ...m, hash };
    if (o.status === "IGNORED") {
      await insertRawMessage({ ...base, status: "IGNORED" });
      continue;
    }
    await insertRawMessage({
      ...base,
      status: o.status,
      parsed: o.parsed,
      confidence: o.confidence,
      matchedRule: o.ruleId,
      transactionId: o.status === "DUPLICATE" ? o.transactionId : null,
      duplicateOf: o.status === "DUPLICATE" ? o.duplicateOf : null,
    });

    if (o.status === "DUPLICATE") {
      if (await absorbDuplicate(m, o, ctx)) pending++;
      continue;
    }
    // Auto-commit complete transactions when the user has turned approval off.
    if (o.mayAutoCommit && ctx.autoCommitProfileId && mayAutoCommit(o.parsed, ctx)) {
      if (await tryAutoCommit(m, o.parsed, o.cat, o.confidence, ctx.autoCommitProfileId)) {
        continue; // committed → not pending
      }
    }
    pending++;
  }
  return pending;
}

/**
 * Re-runs the pipeline over already-stored messages (after a rule change). Resets
 * non-committed rows to NEW, then re-parses them in place. COMMITTED and
 * DUPLICATE are untouched. Returns how many became PENDING.
 */
export async function reprocessStored(): Promise<number> {
  await resetForReprocess();
  const news = await getByStatus("NEW", 100000);
  return reparseStored(news);
}

/**
 * Re-parses a set of already-stored messages in place (prefilter → parse →
 * match → PENDING/IGNORED/DUPLICATE), oldest first so the earliest message of
 * a payment stays the primary. Nothing auto-commits here. Shared by
 * reprocessStored and the ranged re-process. Returns how many became PENDING.
 */
export async function reparseStored(messages: RawMessage[]): Promise<number> {
  const ctx = await loadContext(false);
  let pending = 0;
  const ordered = [...messages].sort((a, b) => a.receivedAt - b.receivedAt);
  for (const m of ordered) {
    const o = await classify(m, ctx);
    if (o.status === "IGNORED") {
      await setStatus(m.id, "IGNORED");
    } else if (o.status === "DUPLICATE") {
      await markDuplicate(
        m.id,
        { transactionId: o.transactionId, duplicateOf: o.duplicateOf },
        o.parsed,
        o.confidence,
        o.ruleId
      );
      await absorbDuplicate(m, o, ctx);
    } else {
      await setStatus(m.id, "PENDING", o.parsed, o.confidence, o.ruleId);
      pending++;
    }
  }
  return pending;
}

/**
 * Forces a single (usually IGNORED) message through parsing → PENDING. The
 * user asked for it, so the generic fallback runs even for email and no
 * duplicate check hides it.
 */
export async function forceParse(id: string): Promise<boolean> {
  const m = await getRawMessage(id);
  if (!m) return false;
  const rules = await getActiveCompiledRules();
  const p = await parseAndScore(m, rules, true);
  await setStatus(id, "PENDING", p.parsed, p.confidence, p.ruleId);
  return true;
}
