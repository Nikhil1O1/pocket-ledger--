import { useRouter } from "expo-router";
import { useState } from "react";
import { Alert } from "react-native";
import { ActionSheet, useToast } from "@/components";
import { getRawMessage, parsedFromMessage } from "@/dao/rawMessages";
import { setReimbursement } from "@/dao/splits";
import {
  createTransaction,
  deleteTransaction,
  setTransactionExcluded,
} from "@/dao/transactions";
import {
  MapMerchantSheet,
  type MapTarget,
} from "@/features/merchant-map/MapMerchantSheet";
import { useTransferLink } from "@/features/transfers/useTransferLink";
import { normalizeMerchantName } from "@/ingestion/rules/normalize";
import { formatWhen } from "@/lib/date";
import { haptics } from "@/lib/haptics";
import { displayMerchant } from "@/lib/merchantName";
import { formatAmount } from "@/lib/money";
import { useLedgerStore } from "@/store/ledgerStore";
import type { TransactionWithTags } from "@/types";

interface TxActionsOptions {
  /** Takes the row off the list right away; the delete follows. */
  drop: (id: string) => void;
  /** Puts the list back when a delete fails. */
  reload: () => void;
}

/**
 * What a transaction row can do (edit, split, running balance, map, exclude, delete with undo),
 * shared by the lists that show rows. Render `sheets` once on the screen.
 */
export function useTxActions({ drop, reload }: TxActionsOptions) {
  const router = useRouter();
  const toast = useToast();
  const bumpRefresh = useLedgerStore((s) => s.bumpRefresh);
  const [menuTx, setMenuTx] = useState<TransactionWithTags | null>(null);
  const [mapTarget, setMapTarget] = useState<MapTarget | null>(null);

  const transfer = useTransferLink();

  const edit = (id: string) =>
    router.push({ pathname: "/transaction/[id]", params: { id } });
  const split = (id: string) =>
    router.push({ pathname: "/split/[txId]", params: { txId: id } });

  // "Map this merchant". Pull UPI ID / normalized merchant from the originating
  // SMS when this was an auto row; fall back to the note otherwise.
  const map = async (tx: TransactionWithTags) => {
    haptics.tick();
    let upiId: string | null = null;
    let merchantNorm: string | null = null;
    let upiClass = null as MapTarget["upiClass"];
    if (tx.rawMessageId) {
      const raw = await getRawMessage(tx.rawMessageId);
      const parsed = raw ? parsedFromMessage(raw) : null;
      upiId = parsed?.upiId ?? null;
      merchantNorm = parsed?.merchantNorm ?? null;
      upiClass = parsed?.upiClass ?? null;
    }
    if (!merchantNorm) merchantNorm = normalizeMerchantName(tx.note);
    if (!merchantNorm && !upiId) {
      toast({ message: "No merchant to map on this transaction.", type: "info" });
      return;
    }
    const title = [tx.note?.trim() || merchantNorm, upiId].filter(Boolean).join(" · ");
    setMapTarget({
      title: title || "Merchant",
      upiId,
      upiClass,
      merchantNorm,
      categoryId: tx.categoryId,
      tagNames: tx.tags.map((t) => t.name),
    });
  };

  const toggleExcluded = async (tx: TransactionWithTags) => {
    await setTransactionExcluded(tx.id, !tx.excluded);
    haptics.confirm();
    toast({
      message: tx.excluded ? "Counted in totals again" : "Excluded from totals",
      actionLabel: "Undo",
      onAction: async () => {
        await setTransactionExcluded(tx.id, tx.excluded);
        bumpRefresh();
      },
    });
    bumpRefresh();
  };

  /**
   * Deleting a split transaction takes its split rows with it (FK cascade), and
   * Undo re-creates the row under a fresh id — so the shares can't come back.
   * Ask first when there's a balance riding on it.
   */
  const remove = (tx: TransactionWithTags) => {
    if (tx.splitCount > 0) {
      Alert.alert(
        "Delete a split transaction?",
        `It's split with ${tx.splitCount} ${tx.splitCount === 1 ? "person" : "people"}. Deleting it clears those shares from your balances, and Undo won't bring them back.`,
        [
          { text: "Cancel", style: "cancel" },
          { text: "Delete", style: "destructive", onPress: () => doRemove(tx) },
        ]
      );
      return;
    }
    doRemove(tx);
  };

  const doRemove = async (tx: TransactionWithTags) => {
    drop(tx.id);
    haptics.warning();
    try {
      await deleteTransaction(tx.id);
      bumpRefresh();
    } catch {
      toast({ message: "Couldn’t delete. Try again.", type: "error" });
      reload();
      return;
    }
    toast({
      message: "Transaction deleted",
      actionLabel: "Undo",
      type: "info",
      onAction: async () => {
        const id = await createTransaction({
          profileId: tx.profileId,
          categoryId: tx.categoryId,
          amount: tx.amount,
          type: tx.type,
          timestamp: tx.timestamp,
          note: tx.note,
          tagNames: tx.tags.map((t) => t.name),
          excluded: tx.excluded,
          accountId: tx.accountId,
          reimbursement: tx.reimbursement,
          onCard: tx.onCard,
          transferPersonId: tx.transferPersonId,
        });
        if (tx.reimbursement && tx.myShare) await setReimbursement(id, true, tx.myShare);
        bumpRefresh();
      },
    });
  };

  const sheets = (
    <>
      <ActionSheet
        visible={menuTx !== null}
        onClose={() => setMenuTx(null)}
        title={menuTx ? displayMerchant(menuTx.note) || "Transaction" : undefined}
        subtitle={menuTx ? `${formatAmount(menuTx.amount)} · ${formatWhen(menuTx.timestamp)}` : undefined}
        actions={
          menuTx
            ? [
                { key: "edit", label: "Edit", icon: "PencilSimple", onPress: () => edit(menuTx.id) },
                ...(menuTx.type === "DEBIT" && !menuTx.transferPersonId
                  ? [{ key: "split", label: "Split", icon: "Users", onPress: () => split(menuTx.id) }]
                  : []),
                ...(menuTx.transferPersonId
                  ? [
                      {
                        key: "unlink",
                        label: `Take off ${menuTx.transferPersonName}’s balance`,
                        icon: "ArrowsLeftRight",
                        onPress: () => transfer.unlink(menuTx),
                      },
                    ]
                  : menuTx.onCard || menuTx.splitCount > 0 || menuTx.reimbursement
                    ? []
                    : [
                        {
                          key: "transfer",
                          label: "Add to a running balance",
                          icon: "ArrowsLeftRight",
                          onPress: () => transfer.pick(menuTx),
                        },
                      ]),
                { key: "map", label: "Map merchant", icon: "Storefront", onPress: () => map(menuTx) },
                // Card entries and running balances are in no total to begin with.
                ...(menuTx.onCard || menuTx.transferPersonId
                  ? []
                  : [
                      {
                        key: "exclude",
                        label: menuTx.excluded ? "Count in totals" : "Exclude from totals",
                        icon: menuTx.excluded ? "CheckCircle" : "Prohibit",
                        onPress: () => toggleExcluded(menuTx),
                      },
                    ]),
                { key: "delete", label: "Delete", icon: "Trash", destructive: true, onPress: () => remove(menuTx) },
              ]
            : []
        }
      />
      <MapMerchantSheet
        target={mapTarget}
        onClose={() => setMapTarget(null)}
        onSaved={bumpRefresh}
      />
      {transfer.sheet}
    </>
  );

  return { edit, split, remove, openMenu: setMenuTx, sheets };
}
