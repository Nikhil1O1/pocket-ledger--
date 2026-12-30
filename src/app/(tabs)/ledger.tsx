import { AppIcon } from "@/components/AppIcon";
import { format } from "date-fns";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, SectionList, StyleSheet, View } from "react-native";
import Animated, { FadeIn } from "react-native-reanimated";
import { TextInput } from "@/components/Text";
import {
  LargeTitle,
  Chip,
  DayHeader,
  EmptyState,
  FAB,
  FAB_CLEARANCE,
  useFabScroll,
  MonthPickerSheet,
  MonthSwitcher,
  Screen,
  TxRow,
} from "@/components";
import { listAccounts } from "@/dao/accounts";
import type { FetchTxOptions } from "@/dao/transactions";
import { LedgerFilterSheet } from "@/features/ledger/LedgerFilterSheet";
import { useTxActions } from "@/features/ledger/useTxActions";
import { useTxPages } from "@/features/ledger/useTxPages";
import { accountDisplayName } from "@/lib/account";
import { monthBounds } from "@/lib/date";
import { countedNet } from "@/lib/totals";
import { useLedgerStore } from "@/store/ledgerStore";
import { useMetaStore } from "@/store/metaStore";
import { useTheme } from "@/theme";
import type { Account, TxType } from "@/types";

type TypeFilter = "ALL" | TxType;

export default function LedgerScreen() {
  const fab = useFabScroll();
  const { colors } = useTheme();
  const router = useRouter();
  const params = useLocalSearchParams<{
    categoryId?: string;
    type?: string;
    accountId?: string;
  }>();

  const profileId = useLedgerStore((s) => s.profileId);
  const month = useLedgerStore((s) => s.month);
  const refreshKey = useLedgerStore((s) => s.refreshKey);
  const setMonth = useLedgerStore((s) => s.setMonth);
  const stepMonth = useLedgerStore((s) => s.stepMonth);
  const categories = useMetaStore((s) => s.categories);
  const tags = useMetaStore((s) => s.tags);

  const [typeFilter, setTypeFilter] = useState<TypeFilter>("ALL");
  const [categoryFilter, setCategoryFilter] = useState<string | null>(null);
  const [accountFilter, setAccountFilter] = useState<string | null>(null);
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [filterSheet, setFilterSheet] = useState(false);
  const [monthSheet, setMonthSheet] = useState(false);

  // Deep link from the dashboard (category) or Accounts screen (account).
  useEffect(() => {
    if (params.categoryId) setCategoryFilter(params.categoryId);
    if (params.accountId) setAccountFilter(params.accountId);
    if (params.type === "DEBIT" || params.type === "CREDIT") {
      setTypeFilter(params.type);
    }
  }, [params.categoryId, params.accountId, params.type]);

  useEffect(() => {
    // Credit cards have their own tab.
    listAccounts().then((all) => setAccounts(all.filter((a) => a.type !== "CREDIT_CARD")));
  }, [refreshKey]);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search.trim()), 300);
    return () => clearTimeout(t);
  }, [search]);

  const filter = useMemo<FetchTxOptions | null>(() => {
    if (!profileId) return null;
    const { start, end } = monthBounds(month);
    return {
      profileId,
      startTs: start,
      endTs: end,
      type: typeFilter === "ALL" ? undefined : typeFilter,
      categoryId: categoryFilter ?? undefined,
      accountId: accountFilter ?? undefined,
      tagId: tagFilter ?? undefined,
      search: debouncedSearch || undefined,
      onCard: false,
    };
  }, [
    profileId,
    month,
    typeFilter,
    categoryFilter,
    accountFilter,
    tagFilter,
    debouncedSearch,
  ]);

  // Day nets follow the dashboard's rules, so they add up to the month total.
  const { sections, loading, loadingMore, loadMore, reload, drop } = useTxPages(filter, countedNet);
  const actions = useTxActions({ drop, reload });

  const openAdd = () =>
    router.push({ pathname: "/transaction/[id]", params: { id: "new" } });

  const filtersActive =
    typeFilter !== "ALL" ||
    categoryFilter !== null ||
    accountFilter !== null ||
    tagFilter !== null ||
    debouncedSearch !== "";
  const filterCategory = categories.find((c) => c.id === categoryFilter) ?? null;
  const filterAccount = accounts.find((a) => a.id === accountFilter) ?? null;
  const filterTag = tags.find((t) => t.id === tagFilter) ?? null;

  const facetCount =
    (categoryFilter !== null ? 1 : 0) + (accountFilter !== null ? 1 : 0) + (tagFilter !== null ? 1 : 0);

  const clearFilters = () => {
    setTypeFilter("ALL");
    setCategoryFilter(null);
    setAccountFilter(null);
    setTagFilter(null);
    setSearch("");
  };

  return (
    <Screen>
      <LargeTitle
        title="Ledger"
        right={
          <MonthSwitcher
            date={month}
            onPrev={() => stepMonth(-1)}
            onNext={() => stepMonth(1)}
            onPressLabel={() => setMonthSheet(true)}
          />
        }
      />

      <View style={styles.filters}>
        <View style={styles.searchRow}>
          <View style={[styles.searchWrap, { backgroundColor: colors.surface }]}>
            <AppIcon name="MagnifyingGlass" size={18} color={colors.textTertiary} />
            <TextInput
              value={search}
              onChangeText={setSearch}
              placeholder="Search merchants, notes, amounts"
              placeholderTextColor={colors.textTertiary}
              cursorColor={colors.accent}
              selectionColor={colors.accent}
              style={[styles.searchInput, { color: colors.text }]}
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="search"
            />
            {search ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Clear search"
                hitSlop={10}
                onPress={() => setSearch("")}
              >
                <AppIcon name="XCircle" size={18} weight="fill" color={colors.textTertiary} />
              </Pressable>
            ) : null}
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Filter transactions"
            onPress={() => setFilterSheet(true)}
            style={[styles.filterBtn, { backgroundColor: colors.surface }]}
          >
            <AppIcon name="SlidersHorizontal" size={20} color={colors.text} />
            {facetCount > 0 ? (
              <View style={[styles.filterDot, { backgroundColor: colors.accent, borderColor: colors.bg }]} />
            ) : null}
          </Pressable>
        </View>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.chipsRow}
          keyboardShouldPersistTaps="handled"
        >
          {(
            [
              ["ALL", "All"],
              ["DEBIT", "Spent"],
              ["CREDIT", "Received"],
            ] as const
          ).map(([value, label]) => (
            <Chip
              key={value}
              label={label}
              selected={typeFilter === value}
              onPress={() => setTypeFilter(value)}
            />
          ))}
          {categoryFilter !== null ? (
            <Chip
              label={filterCategory?.name ?? "Category"}
              selected
              onPress={() => setFilterSheet(true)}
              onRemove={() => setCategoryFilter(null)}
            />
          ) : null}
          {accountFilter !== null ? (
            <Chip
              label={filterAccount ? accountDisplayName(filterAccount) : "Account"}
              selected
              onPress={() => setFilterSheet(true)}
              onRemove={() => setAccountFilter(null)}
            />
          ) : null}
          {tagFilter !== null ? (
            <Chip
              label={filterTag?.name ?? "Tag"}
              selected
              onPress={() => setFilterSheet(true)}
              onRemove={() => setTagFilter(null)}
            />
          ) : null}
        </ScrollView>
      </View>

      {loading ? null : sections.length === 0 ? (
        filtersActive ? (
          <EmptyState
            icon="MagnifyingGlass"
            title="Nothing matches"
            subtitle="Try a different search or clear the filters."
            ctaLabel="Clear filters"
            onCta={clearFilters}
          />
        ) : (
          <EmptyState
            icon="Receipt"
            title={`Nothing logged in ${format(month, "MMMM")}`}
            subtitle="Transactions show up here as they arrive, or add one yourself."
            ctaLabel="Add expense"
            onCta={openAdd}
          />
        )
      ) : (
        <Animated.View entering={FadeIn.duration(220)} style={styles.flex}>
        <SectionList
          sections={sections}
          keyExtractor={(item) => item.id}
          renderItem={({ item }) => (
            <TxRow
              tx={item}
              onPress={() => actions.edit(item.id)}
              onLongPress={() => actions.openMenu(item)}
              onDelete={() => actions.remove(item)}
              onSplit={item.transferPersonId ? undefined : () => actions.split(item.id)}
            />
          )}
          renderSectionHeader={({ section }) => (
            <DayHeader label={section.title} net={section.net} />
          )}
          stickySectionHeadersEnabled
          onEndReached={loadMore}
          onEndReachedThreshold={0.4}
          onScroll={fab.onScroll}
          scrollEventThrottle={32}
          contentContainerStyle={styles.listContent}
          ListFooterComponent={
            loadingMore ? (
              <ActivityIndicator
                style={styles.footer}
                color={colors.textSecondary}
              />
            ) : null
          }
        />
        </Animated.View>
      )}

      <FAB onPress={openAdd} hidden={fab.hidden} />

      <LedgerFilterSheet
        visible={filterSheet}
        onClose={() => setFilterSheet(false)}
        categories={categories}
        accounts={accounts}
        tags={tags}
        categoryId={categoryFilter}
        accountId={accountFilter}
        tagId={tagFilter}
        onCategory={setCategoryFilter}
        onAccount={setAccountFilter}
        onTag={setTagFilter}
      />
      {actions.sheets}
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
  filters: { paddingBottom: 8, gap: 12 },
  searchRow: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 16 },
  searchWrap: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 14,
    height: 46,
    borderRadius: 23,
  },
  searchInput: { flex: 1, fontSize: 15, paddingVertical: 0 },
  filterBtn: {
    width: 46,
    height: 46,
    borderRadius: 23,
    alignItems: "center",
    justifyContent: "center",
  },
  filterDot: {
    position: "absolute",
    top: 7,
    right: 7,
    width: 9,
    height: 9,
    borderRadius: 5,
    borderWidth: 1.5,
  },
  chipsRow: { flexDirection: "row", gap: 8, paddingHorizontal: 16 },
  listContent: { paddingBottom: FAB_CLEARANCE },
  footer: { paddingVertical: 16 },
});
