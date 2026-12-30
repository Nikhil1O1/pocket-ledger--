import { useState } from "react";
import { Alert } from "react-native";
import { useToast } from "@/components";
import {
  linkMany,
  linkTransfer,
  undoLink,
  unlinkTransfer,
  type LinkResult,
} from "@/dao/transfers";
import { PersonPickerSheet } from "@/features/split/PersonPickerSheet";
import { haptics } from "@/lib/haptics";
import { useLedgerStore } from "@/store/ledgerStore";
import type { Person, TransactionWithTags } from "@/types";

/** After a first link: asks whether older payments with the same party belong too. */
export function offerEarlier(
  { earlier }: LinkResult,
  person: Pick<Person, "id" | "name">,
  onAdded: () => void
): void {
  const n = earlier.length;
  if (!n) return;
  const them = n === 1 ? "it" : "them";
  Alert.alert(
    `Add ${n} earlier ${n === 1 ? "payment" : "payments"} too?`,
    `${n === 1 ? "It looks" : "They look"} like the same person. Adding ${them} to ${person.name}’s balance takes ${them} out of your totals.`,
    [
      { text: "Not now", style: "cancel" },
      {
        text: "Add",
        onPress: async () => {
          await linkMany(earlier, person.id);
          haptics.confirm();
          onAdded();
        },
      },
    ]
  );
}

/** Puts a row on someone's running balance, or takes it off. Render `sheet` once. */
export function useTransferLink() {
  const toast = useToast();
  const bumpRefresh = useLedgerStore((s) => s.bumpRefresh);
  const [tx, setTx] = useState<TransactionWithTags | null>(null);

  const link = async (id: string, person: Person) => {
    const linked = await linkTransfer(id, person.id);
    if (!linked) {
      toast({ message: "This payment can’t go on a running balance.", type: "error" });
      return;
    }
    haptics.confirm();
    bumpRefresh();
    toast({
      message: linked.learned.length
        ? `On ${person.name}’s balance. Later ones like this join by themselves.`
        : `On ${person.name}’s balance`,
      type: "success",
      actionLabel: "Undo",
      onAction: async () => {
        await undoLink(id, linked);
        bumpRefresh();
      },
    });
    offerEarlier(linked, person, bumpRefresh);
  };

  const unlink = async (row: Pick<TransactionWithTags, "id" | "transferPersonId" | "transferPersonName">) => {
    const personId = row.transferPersonId;
    await unlinkTransfer(row.id);
    haptics.select();
    bumpRefresh();
    toast({
      message: `Off ${row.transferPersonName}’s balance. It counts in totals again.`,
      type: "info",
      actionLabel: "Undo",
      onAction: async () => {
        if (personId) await linkMany([row.id], personId);
        bumpRefresh();
      },
    });
  };

  const sheet = (
    <PersonPickerSheet
      visible={tx !== null}
      onClose={() => setTx(null)}
      title="Running balance with"
      selectedIds={[]}
      onToggle={(person) => {
        const id = tx?.id;
        setTx(null);
        if (id) link(id, person);
      }}
    />
  );

  return { pick: setTx, unlink, sheet };
}
