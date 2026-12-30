import { useCallback, useEffect, useState } from "react";
import type { LearnedSide } from "@/dao/accounts";
import { getPendingMessages, markIgnored } from "@/dao/rawMessages";
import {
  reinforceRoute,
  updateRoute,
  upsertMerchantRoute,
  upsertUpiRoute,
} from "@/dao/merchantRoutes";
import { findOrCreateTag } from "@/dao/tags";
import { useLedgerStore } from "@/store/ledgerStore";
import { useMetaStore } from "@/store/metaStore";
import { useReviewStore } from "@/store/reviewStore";
import type { RawMessage, TransactionInput, UpiClass } from "@/types";
import { commitReviewed, undoReviewed, type Committed } from "./commitReviewed";

/**
 * What the review card decided about learning. Reinforcement of an existing route
 * is automatic (stats only); creating/updating a route happens ONLY when
 * `remember` is on (opt-in, default OFF — spec §5.1).
 */
export interface LearnDecision {
  /** Route that pre-filled this card, if any (for hit_count/last_seen reinforce). */
  matchedRouteId: string | null;
  /** Whether the user changed the pre-filled category (suppresses reinforcement). */
  categoryChanged: boolean;
  /** The "Remember this merchant" switch. */
  remember: boolean;
  /** Where to save when remembering: exact VPA vs normalized merchant name. */
  scope: "UPI" | "MERCHANT";
  upiId: string | null;
  upiClass: UpiClass | null;
  merchantNorm: string | null;
  /** Display label to store (person name for P2P, else a merchant label). */
  displayName: string | null;
}

async function resolveTagIds(names: string[]): Promise<string[]> {
  const ids: string[] = [];
  for (const n of names) {
    const t = await findOrCreateTag(n);
    ids.push(t.id);
  }
  return ids;
}

/**
 * Applies a card's learning decision after the transaction is committed.
 * Reinforcement (hit_count/last_seen on the matched route) is automatic when the
 * pre-filled category was kept; creating/updating a route happens only when the
 * "Remember this merchant" switch was on. Returns the learned label for the
 * toast, or null when nothing was learned.
 */
async function applyLearning(
  learn: LearnDecision,
  input: TransactionInput,
  txId: string
): Promise<string | null> {
  if (learn.matchedRouteId && !learn.categoryChanged) {
    await reinforceRoute(learn.matchedRouteId);
  }

  if (!learn.remember) return null;

  // Correction: the user changed a pre-filled category and opted in — fix the
  // rule that mis-categorized this rather than creating a parallel one.
  if (learn.matchedRouteId && learn.categoryChanged) {
    const tagIds = await resolveTagIds(input.tagNames);
    await updateRoute(learn.matchedRouteId, {
      categoryId: input.categoryId,
      tagIds,
    });
    return learn.displayName ?? "rule";
  }

  if (!input.categoryId && !learn.displayName) return null; // nothing useful to save

  const tagIds = await resolveTagIds(input.tagNames);

  if (learn.scope === "UPI" && learn.upiId) {
    await upsertUpiRoute({
      upiId: learn.upiId,
      categoryId: input.categoryId,
      tagIds,
      displayName: learn.displayName,
      upiClass: learn.upiClass,
      createdFrom: txId,
    });
    return learn.displayName ?? learn.upiId;
  }

  if (learn.merchantNorm) {
    await upsertMerchantRoute({
      pattern: learn.merchantNorm,
      categoryId: input.categoryId,
      tagIds,
      displayName: learn.displayName,
      createdFrom: txId,
    });
    return learn.displayName ?? learn.merchantNorm;
  }
  return null;
}

/**
 * Owns the in-popup pending queue and the commit/dismiss/skip/undo actions.
 * Commits create AUTO transactions and link the raw message; undo reverses both.
 */
export function useReviewQueue() {
  const [queue, setQueue] = useState<RawMessage[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const bumpRefresh = useLedgerStore((s) => s.bumpRefresh);
  const refreshCount = useReviewStore((s) => s.refresh);
  const reloadTags = useMetaStore((s) => s.reloadTags);

  const reload = useCallback(async () => {
    setLoading(true);
    const pending = await getPendingMessages();
    setQueue(pending);
    setTotal(pending.length);
    setLoading(false);
  }, []);

  useEffect(() => {
    reload();
  }, [reload]);

  const current = queue[0] ?? null;
  const position = total - queue.length + 1;

  const dequeue = (id: string) =>
    setQueue((q) => q.filter((m) => m.id !== id));

  const confirm = useCallback(
    async (
      message: RawMessage,
      input: TransactionInput,
      learn?: LearnDecision
    ): Promise<Committed & { learned: string | null }> => {
      const { txId, newAccount, typed } = await commitReviewed(message, input);

      const learned = learn ? await applyLearning(learn, input, txId) : null;

      // Newly created tags (typed in the card or stored on a learned route) must
      // be visible to the *next* card's TagInput + pre-fill, so refresh the cache.
      await reloadTags();

      bumpRefresh();
      dequeue(message.id);
      await refreshCount();
      return { txId, newAccount, learned, typed };
    },
    [bumpRefresh, refreshCount, reloadTags]
  );

  /** Reverses a confirm: deletes the tx and puts the message back to PENDING. */
  const undoConfirm = useCallback(
    async (message: RawMessage, txId: string, typed: LearnedSide | null) => {
      await undoReviewed(message, txId, typed);
      bumpRefresh();
      await refreshCount();
      await reload();
    },
    [bumpRefresh, refreshCount, reload]
  );

  const dismiss = useCallback(
    async (message: RawMessage) => {
      await markIgnored(message.id);
      dequeue(message.id);
      await refreshCount();
    },
    [refreshCount]
  );

  const skip = useCallback((message: RawMessage) => {
    setQueue((q) => {
      const rest = q.filter((m) => m.id !== message.id);
      return [...rest, message];
    });
  }, []);

  return {
    current,
    queue,
    total,
    position,
    loading,
    confirm,
    undoConfirm,
    dismiss,
    skip,
    reload,
  };
}
