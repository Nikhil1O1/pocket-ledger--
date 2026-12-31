import { useCallback, useEffect, useMemo, useState } from "react";
import { fetchTransactionsWithTags, type FetchTxOptions } from "@/dao/transactions";
import { dayHeaderLabel, dayKey } from "@/lib/date";
import { useLedgerStore } from "@/store/ledgerStore";
import type { TransactionWithTags } from "@/types";

const PAGE_SIZE = 50;

/**
 * A paged transaction list grouped by day, reloaded when the filter or the data
 * changes. `filter` must be memoized; null loads nothing yet. `net` says what a
 * row adds to its day's total.
 */
export function useTxPages(
  filter: FetchTxOptions | null,
  net: (tx: TransactionWithTags) => number
) {
  const refreshKey = useLedgerStore((s) => s.refreshKey);
  const [items, setItems] = useState<TransactionWithTags[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);

  const reload = useCallback(async () => {
    if (!filter) return;
    setLoading(true);
    const rows = await fetchTransactionsWithTags({ ...filter, limit: PAGE_SIZE, offset: 0 });
    setItems(rows);
    setHasMore(rows.length === PAGE_SIZE);
    setLoading(false);
  }, [filter]);

  useEffect(() => {
    reload();
  }, [reload, refreshKey]);

  const loadMore = async () => {
    if (!filter || loadingMore || !hasMore || loading) return;
    setLoadingMore(true);
    const rows = await fetchTransactionsWithTags({
      ...filter,
      limit: PAGE_SIZE,
      offset: items.length,
    });
    setItems((prev) => [...prev, ...rows]);
    setHasMore(rows.length === PAGE_SIZE);
    setLoadingMore(false);
  };

  /** Takes a row off the list at once, ahead of the delete itself. */
  const drop = (id: string) => setItems((prev) => prev.filter((t) => t.id !== id));

  const sections = useMemo(() => {
    const map = new Map<string, TransactionWithTags[]>();
    for (const tx of items) {
      const k = dayKey(tx.timestamp);
      const arr = map.get(k) ?? [];
      arr.push(tx);
      map.set(k, arr);
    }
    return Array.from(map.entries()).map(([k, data]) => ({
      key: k,
      title: dayHeaderLabel(data[0].timestamp),
      net: data.reduce((s, t) => s + net(t), 0),
      data,
    }));
  }, [items, net]);

  return { sections, loading, loadingMore, loadMore, reload, drop };
}
