import { useRouter } from "expo-router";
import { useEffect, useState } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import Animated, { FadeIn } from "react-native-reanimated";
import { AppIcon } from "@/components/AppIcon";
import { Avatar } from "@/components/Avatar";
import { Text } from "@/components/Text";
import { EmptyState, HeroStat, ListGroup, ListRow } from "@/components";
import { listBalances } from "@/dao/transfers";
import { PersonPickerSheet } from "@/features/split/PersonPickerSheet";
import { formatAmount } from "@/lib/money";
import { BALANCE_LABEL, balanceState } from "@/lib/transfers";
import { useLedgerStore } from "@/store/ledgerStore";
import { tabularNums, typography, useTheme } from "@/theme";
import type { PersonBalance } from "@/types";

interface BalancesPaneProps {
  /** The header's add button was pressed: pick whose balance to open. */
  adding: boolean;
  onAddingDone: () => void;
}

/** Everyone money goes back and forth with, and whether it has all come back. */
export function BalancesPane({ adding, onAddingDone }: BalancesPaneProps) {
  const { colors } = useTheme();
  const router = useRouter();
  const refreshKey = useLedgerStore((s) => s.refreshKey);
  const [people, setPeople] = useState<PersonBalance[] | null>(null);

  useEffect(() => {
    let active = true;
    listBalances().then((p) => active && setPeople(p));
    return () => {
      active = false;
    };
  }, [refreshKey]);

  const open = (id: string) => router.push({ pathname: "/transfers/[id]", params: { id } });

  const picker = (
    <PersonPickerSheet
      visible={adding}
      onClose={onAddingDone}
      title="Running balance with"
      selectedIds={[]}
      onToggle={(p) => {
        onAddingDone();
        open(p.id);
      }}
    />
  );

  if (!people) return picker;

  if (people.length === 0) {
    return (
      <>
        <EmptyState
          icon="ArrowsLeftRight"
          title="See if money you sent has come back"
          subtitle="Long-press a payment in the Ledger and choose Add to a running balance. At zero, you’re even."
          ctaLabel="Open Ledger"
          onCta={() => router.push("/ledger")}
        />
        {picker}
      </>
    );
  }

  const toCome = people.reduce((s, p) => s + Math.max(p.balance, 0), 0);
  const iOwe = people.reduce((s, p) => s + Math.max(-p.balance, 0), 0);

  return (
    <Animated.View entering={FadeIn.duration(220)} style={styles.flex}>
      <ScrollView contentContainerStyle={styles.content}>
        <HeroStat
          label="To come back to you"
          value={toCome}
          animate
          paise="auto"
          sub={
            iOwe > 0
              ? `You owe ${formatAmount(iOwe)}`
              : toCome > 0
                ? "Not counted in Home"
                : "Everything’s even"
          }
        />
        <ListGroup>
          {people.map((p) => {
            const state = balanceState(p.balance);
            const settled = state === "SETTLED";
            return (
              <ListRow
                key={p.id}
                leading={<Avatar name={p.name} muted={settled} />}
                title={p.name}
                subtitle={`Sent ${formatAmount(p.sent)} · Got ${formatAmount(p.received)}`}
                onPress={() => open(p.id)}
                trailing={
                  <View style={styles.trailing}>
                    <View style={styles.amounts}>
                      {settled ? null : (
                        <Text style={[typography.headline, tabularNums, { color: colors.text }]}>
                          {formatAmount(Math.abs(p.balance))}
                        </Text>
                      )}
                      <Text style={[typography.caption, { color: colors.textSecondary }]}>
                        {BALANCE_LABEL[state]}
                      </Text>
                    </View>
                    <AppIcon
                      name={settled ? "Check" : "chevron-forward"}
                      size={16}
                      color={settled ? colors.positive : colors.textTertiary}
                    />
                  </View>
                }
              />
            );
          })}
        </ListGroup>
      </ScrollView>
      {picker}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 20, paddingTop: 8, gap: 20, paddingBottom: 40 },
  trailing: { flexDirection: "row", alignItems: "center", gap: 6 },
  amounts: { alignItems: "flex-end" },
});
