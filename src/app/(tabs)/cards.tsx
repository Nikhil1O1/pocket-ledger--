import { format } from "date-fns";
import { useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ActivityIndicator, SectionList, StyleSheet, View } from "react-native";
import Animated, { FadeIn } from "react-native-reanimated";
import { Text } from "@/components/Text";
import {
  AccountPickerSheet,
  DayHeader,
  EmptyState,
  FAB,
  FAB_CLEARANCE,
  HeroStat,
  LargeTitle,
  ListGroup,
  ListRow,
  MonthPickerSheet,
  MonthSwitcher,
  Screen,
  TxRow,
  useFabScroll,
  useToast,
} from "@/components";
import { assignCard, getCardsOverview } from "@/dao/cards";
import type { FetchTxOptions } from "@/dao/transactions";
import { CardOwedSheet } from "@/features/cards/CardOwedSheet";
import { useTxActions } from "@/features/ledger/useTxActions";
import { useTxPages } from "@/features/ledger/useTxPages";
import { accountDisplayName } from "@/lib/account";
import { monthBounds } from "@/lib/date";
import { haptics } from "@/lib/haptics";
import { formatAmount } from "@/lib/money";
import { cardNet } from "@/lib/totals";
import { useLedgerStore } from "@/store/ledgerStore";
import { tabularNums, typography, useTheme } from "@/theme";
import type { CardsOverview, CardSummary } from "@/types";

/** Selection value for entries whose message didn't name a card. */
const NO_CARD = "none";

const owedLabel = (amount: number) =>
  `${formatAmount(amount)} ${amount < 0 ? "overpaid" : "owed"}`;

/** "₹1,200 spent · ₹800 paid", for one month. */
const monthLine = (m: { spent: number; paid: number }) =>
  `${formatAmount(m.spent, "never")} spent · ${formatAmount(m.paid, "never")} paid`;

/**
 * Credit cards: what each one owes, and the month's purchases, refunds and
 * payments. Owed covers all time, like Split: a card balance doesn't reset with
 * the month. None of this counts on Home, which counts the bill when it's paid.
 */
export default function CardsScreen() {
  const fab = useFabScroll();
  const { colors } = useTheme();
  const router = useRouter();
  const navigation = useNavigation<{ setParams(params: { accountId?: string }): void }>();
  const toast = useToast();
  const params = useLocalSearchParams<{ accountId?: string }>();

  const month = useLedgerStore((s) => s.month);
  const refreshKey = useLedgerStore((s) => s.refreshKey);
  const setMonth = useLedgerStore((s) => s.setMonth);
  const stepMonth = useLedgerStore((s) => s.stepMonth);
  const bumpRefresh = useLedgerStore((s) => s.bumpRefresh);

  const [overview, setOverview] = useState<CardsOverview | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [owedCard, setOwedCard] = useState<CardSummary | null>(null);
  const [assignTx, setAssignTx] = useState<string | null>(null);
  const [monthSheet, setMonthSheet] = useState(false);

  // Deep link from the Accounts screen. The param is used up, so opening the
  // same card again after deselecting it still works.
  useEffect(() => {
    if (!params.accountId) return;
    setSelected(params.accountId);
    navigation.setParams({ accountId: undefined });
  }, [params.accountId, navigation]);

  const load = useCallback(async () => {
    const { start, end } = monthBounds(month);
    setOverview(await getCardsOverview(start, end));
  }, [month]);

  useEffect(() => {
    load();
  }, [load, refreshKey]);

  const cards = overview?.cards ?? [];
  const unassigned = overview?.unassigned.count ?? 0;
  // A card that was deleted, or a "No card set" that emptied, clears itself.
  const noCard = selected === NO_CARD && unassigned > 0;
  const card = cards.find((c) => c.id === selected) ?? null;
  const cardId = card?.id;

  const filter = useMemo<FetchTxOptions>(() => {
    // Every month's: the point of this group is to empty it.
    if (noCard) return { onCard: true, accountId: null };
    const { start, end } = monthBounds(month);
    return { onCard: true, accountId: cardId, startTs: start, endTs: end };
  }, [noCard, cardId, month]);

  const { sections, loading, loadingMore, loadMore, reload, drop } = useTxPages(filter, cardNet);
  const actions = useTxActions({ drop, reload });

  const toggle = (id: string) => {
    haptics.select();
    setSelected((cur) => (cur === id ? null : id));
  };

  const openAdd = () =>
    router.push({
      pathname: "/transaction/[id]",
      params: { id: "new", onCard: "1", ...(cardId ? { accountId: cardId } : {}) },
    });

  const chooseCard = async (accountId: string | null) => {
    const target = cards.find((c) => c.id === accountId);
    if (!assignTx || !target) return;
    await assignCard(assignTx, target.id);
    toast({ message: `Moved to ${accountDisplayName(target)}`, type: "success" });
    bumpRefresh();
  };

  const header = (
    <LargeTitle
      title="Cards"
      right={
        <MonthSwitcher
          date={month}
          onPrev={() => stepMonth(-1)}
          onNext={() => stepMonth(1)}
          onPressLabel={() => setMonthSheet(true)}
        />
      }
    />
  );

  if (!overview) return <Screen>{header}</Screen>;

  const owed = (amount: number) => (
    <View style={styles.owed}>
      <Text style={[typography.headline, tabularNums, { color: colors.text }]}>
        {formatAmount(amount)}
      </Text>
      <Text style={[typography.caption, { color: colors.textTertiary }]}>
        {amount < 0 ? "overpaid" : "owed"}
      </Text>
    </View>
  );
  const highlight = { backgroundColor: colors.accentSoft };
  const monthName = format(month, "MMMM");
  const monthTotal = [...cards, overview.unassigned].reduce(
    (sum, c) => ({ spent: sum.spent + c.spent, paid: sum.paid + c.paid }),
    { spent: 0, paid: 0 }
  );

  const summary = (
    <View style={styles.summary}>
      <HeroStat
        label={overview.owed < 0 ? "Overpaid on cards" : "Owed on cards"}
        value={overview.owed}
        animate
        paise="auto"
        sub={`${monthLine(monthTotal)} in ${monthName}`}
      />
      <ListGroup
        footer={
          noCard
            ? cards.length
              ? "Tap an entry below to choose its card. These are from every month."
              : "Add the card in Accounts first, then tap an entry to choose it."
            : card
              ? undefined
              : "Tap a card to see only its entries or set what you owe."
        }
      >
        {cards.flatMap((c) => [
          <ListRow
            key={c.id}
            icon="CreditCard"
            title={accountDisplayName(c)}
            subtitle={monthLine(c)}
            onPress={() => toggle(c.id)}
            accessibilityLabel={`${accountDisplayName(c)}, ${owedLabel(c.owed)}, ${monthLine(c)}${c.id === cardId ? ", selected" : ""}`}
            trailing={owed(c.owed)}
            style={c.id === cardId ? highlight : undefined}
          />,
          ...(c.id === cardId
            ? [
                <ListRow
                  key={`${c.id}:owed`}
                  icon="PencilSimple"
                  title="Set what I owe now"
                  chevron
                  onPress={() => setOwedCard(c)}
                />,
              ]
            : []),
        ])}
        {unassigned > 0 ? (
          <ListRow
            icon="Info"
            title="No card set"
            subtitle={`${unassigned} ${unassigned === 1 ? "entry" : "entries"} to sort`}
            onPress={() => toggle(NO_CARD)}
            trailing={owed(overview.unassigned.owed)}
            style={noCard ? highlight : undefined}
          />
        ) : null}
      </ListGroup>
    </View>
  );

  return (
    <Screen>
      {header}
      {cards.length === 0 && unassigned === 0 ? (
        <EmptyState
          icon="CreditCard"
          title="No credit cards yet"
          subtitle="Cards show up from your bank’s messages, or add one in Accounts with the type Credit Card."
          ctaLabel="Open Accounts"
          onCta={() => router.push({ pathname: "/settings/organize", params: { tab: "accounts" } })}
        />
      ) : (
        <Animated.View entering={FadeIn.duration(220)} style={styles.flex}>
          <SectionList
            sections={sections}
            keyExtractor={(item) => item.id}
            renderItem={({ item }) => (
              <TxRow
                tx={item}
                onPress={() => (noCard && cards.length ? setAssignTx(item.id) : actions.edit(item.id))}
                onLongPress={() => actions.openMenu(item)}
                onDelete={() => actions.remove(item)}
                onSplit={item.type === "DEBIT" ? () => actions.split(item.id) : undefined}
              />
            )}
            renderSectionHeader={({ section }) => (
              <DayHeader label={section.title} net={section.net} />
            )}
            ListHeaderComponent={summary}
            ListEmptyComponent={
              loading ? null : (
                <EmptyState
                  icon="Receipt"
                  title={`Nothing on ${card ? "this card" : "your cards"} in ${monthName}`}
                  subtitle="Purchases, refunds and bill payments show up here as they arrive."
                />
              )
            }
            stickySectionHeadersEnabled
            onEndReached={loadMore}
            onEndReachedThreshold={0.4}
            onScroll={fab.onScroll}
            scrollEventThrottle={32}
            contentContainerStyle={styles.listContent}
            ListFooterComponent={
              loadingMore ? (
                <ActivityIndicator style={styles.footer} color={colors.textSecondary} />
              ) : null
            }
          />
        </Animated.View>
      )}

      <FAB onPress={openAdd} hidden={fab.hidden} />

      {actions.sheets}
      <CardOwedSheet card={owedCard} onClose={() => setOwedCard(null)} onSaved={bumpRefresh} />
      <AccountPickerSheet
        visible={assignTx !== null}
        onClose={() => setAssignTx(null)}
        accounts={cards}
        selectedId={null}
        onSelect={chooseCard}
        noneLabel="No card set"
      />
      <MonthPickerSheet
        visible={monthSheet}
        onClose={() => setMonthSheet(false)}
        selected={month}
        onSelect={setMonth}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  summary: { paddingHorizontal: 20, paddingTop: 8, gap: 20 },
  owed: { alignItems: "flex-end" },
  listContent: { paddingBottom: FAB_CLEARANCE },
  footer: { paddingVertical: 16 },
});
