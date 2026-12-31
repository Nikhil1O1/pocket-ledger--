import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, Alert, ScrollView, StyleSheet, View } from "react-native";
import { AppIcon } from "@/components/AppIcon";
import { Avatar } from "@/components/Avatar";
import {
  ActionSheet,
  Amount,
  Button,
  EmptyState,
  HeroStat,
  ListGroup,
  ListRow,
  PressScale,
  Screen,
} from "@/components";
import { getPerson } from "@/dao/people";
import {
  forgetPayee,
  getTransferEntries,
  listPayees,
  stopTracking,
} from "@/dao/transfers";
import { PersonEditorSheet } from "@/features/split/PersonEditorSheet";
import { useTransferLink } from "@/features/transfers/useTransferLink";
import { formatShortDate } from "@/lib/date";
import { haptics } from "@/lib/haptics";
import { displayMerchant } from "@/lib/merchantName";
import { formatAmount } from "@/lib/money";
import { BALANCE_LABEL, balanceState } from "@/lib/transfers";
import { useLedgerStore } from "@/store/ledgerStore";
import { useTheme } from "@/theme";
import type { PayeeKey, Person, TransferEntry } from "@/types";

/** Where things stood after a payment, in words. */
function standing(balance: number): string {
  const state = balanceState(balance);
  if (state === "SETTLED") return "Settled";
  const amount = formatAmount(Math.abs(balance));
  return state === "THEY_OWE" ? `${amount} to come back` : `You owe ${amount}`;
}

/** One person's running balance, as a statement: every payment and what it left. */
export default function TransfersScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const { colors } = useTheme();
  const refreshKey = useLedgerStore((s) => s.refreshKey);
  const bumpRefresh = useLedgerStore((s) => s.bumpRefresh);
  const { unlink } = useTransferLink();

  const [person, setPerson] = useState<Person | null>(null);
  const [entries, setEntries] = useState<TransferEntry[]>([]);
  const [payees, setPayees] = useState<PayeeKey[]>([]);
  const [loading, setLoading] = useState(true);
  const [menuOpen, setMenuOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [entryMenu, setEntryMenu] = useState<TransferEntry | null>(null);

  const load = useCallback(async () => {
    const [p, e, k] = await Promise.all([getPerson(id), getTransferEntries(id), listPayees(id)]);
    setPerson(p);
    setEntries(e);
    setPayees(k);
    setLoading(false);
  }, [id]);

  useEffect(() => {
    load();
  }, [load, refreshKey]);

  if (loading) {
    return (
      <View style={[styles.loading, { backgroundColor: colors.bg }]}>
        <ActivityIndicator color={colors.accent} />
      </View>
    );
  }
  if (!person) {
    return (
      <Screen edges={[]}>
        <EmptyState icon="User" title="Person not found" />
      </Screen>
    );
  }

  const balance = entries[0]?.balanceAfter ?? 0;
  const state = balanceState(balance);
  const total = (type: TransferEntry["type"]) =>
    entries.reduce((s, e) => (e.type === type ? s + e.amount : s), 0);
  const openTx = (txId: string) =>
    router.push({ pathname: "/transaction/[id]", params: { id: txId } });

  const confirmStop = () =>
    Alert.alert(
      `Stop tracking ${person.name}?`,
      "Their payments stay in the Ledger and count in your totals again.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Stop tracking",
          style: "destructive",
          onPress: async () => {
            await stopTracking(person.id);
            haptics.reject();
            bumpRefresh();
            router.back();
          },
        },
      ]
    );

  const confirmForget = (k: PayeeKey) =>
    Alert.alert(
      `Stop adding payments with ${k.key}?`,
      "Payments already on this balance stay.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Stop",
          style: "destructive",
          onPress: async () => {
            await forgetPayee(k);
            haptics.select();
            bumpRefresh();
          },
        },
      ]
    );

  return (
    <Screen edges={[]}>
      <Stack.Screen
        options={{
          title: person.name,
          headerRight: () => (
            <PressScale
              accessibilityRole="button"
              accessibilityLabel="More options"
              hitSlop={10}
              onPress={() => setMenuOpen(true)}
              haptic={null}
            >
              <AppIcon name="DotsThreeVertical" size={24} color={colors.text} weight="bold" />
            </PressScale>
          ),
        }}
      />
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.heroRow}>
          <HeroStat
            label={BALANCE_LABEL[state]}
            value={Math.abs(balance)}
            animate
            paise="auto"
            sub={`Sent ${formatAmount(total("DEBIT"))} · Got ${formatAmount(total("CREDIT"))}`}
            style={styles.flex}
          />
          <Avatar name={person.name} size={56} muted={state === "SETTLED"} />
        </View>

        <Button
          label="Add a payment"
          icon="Plus"
          onPress={() =>
            router.push({
              pathname: "/transaction/[id]",
              params: { id: "new", transferPersonId: person.id },
            })
          }
          fullWidth
        />

        {entries.length ? (
          <ListGroup title="Payments" footer="These don’t count as spending or income in Home.">
            {entries.map((e) => (
              <ListRow
                key={e.id}
                icon={e.type === "DEBIT" ? "ArrowUpRight" : "ArrowDownLeft"}
                title={displayMerchant(e.note) || (e.type === "DEBIT" ? "Sent" : "Received")}
                subtitle={`${formatShortDate(e.timestamp)} · ${standing(e.balanceAfter)}`}
                onPress={() => openTx(e.id)}
                onLongPress={() => {
                  haptics.longPress();
                  setEntryMenu(e);
                }}
                trailing={<Amount value={e.amount} income={e.type === "CREDIT"} />}
              />
            ))}
          </ListGroup>
        ) : (
          <EmptyState
            icon="ArrowsLeftRight"
            title="No payments yet"
            subtitle={`Long-press a payment in the Ledger and choose Add to a running balance, or add one here.`}
          />
        )}

        {payees.length ? (
          <ListGroup
            title="Added by itself"
            footer="Payments with these names or UPI IDs join this balance. Tap one to stop."
          >
            {payees.map((k) => (
              <ListRow
                key={`${k.kind}:${k.key}`}
                icon={k.kind === "UPI" ? "At" : "User"}
                title={k.kind === "UPI" ? k.key : displayMerchant(k.key)}
                onPress={() => confirmForget(k)}
              />
            ))}
          </ListGroup>
        ) : null}
      </ScrollView>

      <PersonEditorSheet
        visible={editOpen}
        onClose={() => setEditOpen(false)}
        person={{ id: person.id, name: person.name, phone: person.phone }}
        onSaved={bumpRefresh}
      />
      <ActionSheet
        visible={menuOpen}
        onClose={() => setMenuOpen(false)}
        title={person.name}
        actions={[
          { key: "edit", label: "Rename or add phone", icon: "PencilSimple", onPress: () => setEditOpen(true) },
          { key: "stop", label: "Stop tracking", icon: "Prohibit", destructive: true, onPress: confirmStop },
        ]}
      />
      <ActionSheet
        visible={!!entryMenu}
        onClose={() => setEntryMenu(null)}
        title={entryMenu ? formatAmount(entryMenu.amount) : undefined}
        actions={
          entryMenu
            ? [
                { key: "open", label: "Open transaction", icon: "Receipt", onPress: () => openTx(entryMenu.id) },
                {
                  key: "unlink",
                  label: "Take off this balance",
                  icon: "ArrowsLeftRight",
                  onPress: () =>
                    unlink({
                      id: entryMenu.id,
                      transferPersonId: person.id,
                      transferPersonName: person.name,
                    }),
                },
              ]
            : []
        }
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  loading: { flex: 1, alignItems: "center", justifyContent: "center" },
  content: { paddingHorizontal: 20, paddingTop: 12, gap: 20, paddingBottom: 40 },
  heroRow: { flexDirection: "row", alignItems: "center", gap: 16 },
});
