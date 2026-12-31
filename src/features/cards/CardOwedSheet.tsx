import { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import { BottomSheet, Button, SegmentedControl, TextField, useToast } from "@/components";
import { setCardOwed } from "@/dao/cards";
import { accountDisplayName } from "@/lib/account";
import { haptics } from "@/lib/haptics";
import { parseAmount, RUPEE, sanitizeAmountInput } from "@/lib/money";
import type { CardSummary } from "@/types";

interface CardOwedSheetProps {
  /** The card to correct; null keeps the sheet closed. */
  card: CardSummary | null;
  onClose: () => void;
  onSaved: () => void;
}

/**
 * "Set what I owe now". The app only knows a card from the first message it
 * read, so the user tells it the balance once; purchases and payments move it
 * from there.
 */
export function CardOwedSheet({ card, onClose, onSaved }: CardOwedSheetProps) {
  const toast = useToast();
  const [raw, setRaw] = useState("");
  const [side, setSide] = useState<"owed" | "overpaid">("owed");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!card) return;
    setRaw(card.owed ? String(Math.abs(card.owed)) : "");
    setSide(card.owed < 0 ? "overpaid" : "owed");
  }, [card]);

  const save = async () => {
    if (busy || !card || raw === "") return;
    setBusy(true);
    try {
      const amount = parseAmount(raw);
      await setCardOwed(card.id, side === "overpaid" ? 0 - amount : amount);
      haptics.confirm();
      onSaved();
      onClose();
    } catch {
      toast({ message: "Couldn’t save the amount.", type: "error" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <BottomSheet visible={card !== null} onClose={onClose} title="What do you owe now?">
      <View style={styles.body}>
        <SegmentedControl
          segments={[
            { label: "I owe", value: "owed" },
            { label: "Overpaid", value: "overpaid" },
          ]}
          value={side}
          onChange={setSide}
        />
        <TextField
          label={card ? `${side === "overpaid" ? "Overpaid" : "Owed"} on ${accountDisplayName(card)} (${RUPEE})` : undefined}
          hint="Your bank’s app shows it. New purchases and payments adjust it from here."
          value={raw}
          onChangeText={(t) => setRaw(sanitizeAmountInput(t))}
          placeholder="0"
          keyboardType="decimal-pad"
          numeric
          autoFocus
          onSubmitEditing={save}
        />
        <Button label="Save" onPress={save} loading={busy} disabled={raw === ""} fullWidth />
      </View>
    </BottomSheet>
  );
}

const styles = StyleSheet.create({
  body: { gap: 14, paddingBottom: 8 },
});
