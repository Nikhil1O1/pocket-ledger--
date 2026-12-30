import { CARDS_NOTICE_KEY } from "@/db/cardBackfill";
import { getDb } from "@/db/client";
import { CARD_BILL_CATEGORY } from "@/db/seedCardBill";
import { CARD_REFUND_RULE_IDS, cardSignal, isCardBillPayee } from "@/ingestion/cardSignal";
import { toPaise, toRupees } from "@/lib/split";
import type { Account, AccountType, CardSummary, CardsOverview } from "@/types";
import { getCategoryIdByName } from "./categories";
import { kvDelete, kvGet } from "./kv";

/**
 * The card side of the ledger (`transactions.on_card = 1`). Nothing here is
 * scoped to a profile: a card has one bill, whichever profile a purchase is in.
 */

/** Rounds off float dust, so a paid-off card owes exactly 0. */
const exact = (n: number) => toRupees(toPaise(n));

const NET = "CASE t.type WHEN 'DEBIT' THEN t.amount ELSE -t.amount END";

/** Balance columns over the joined card entries `t`; binds start, end, start, end. */
const balance = (net = NET) => `
  COUNT(t.id) AS entries,
  COALESCE(SUM(${net}), 0) AS net,
  COALESCE(SUM(CASE WHEN t.type = 'DEBIT'  AND t.timestamp >= ? AND t.timestamp < ? THEN t.amount END), 0) AS spent,
  COALESCE(SUM(CASE WHEN t.type = 'CREDIT' AND t.timestamp >= ? AND t.timestamp < ? THEN t.amount END), 0) AS paid`;

interface BalanceRow {
  entries: number;
  net: number;
  spent: number;
  paid: number;
}

/**
 * Every card with what it owes now (all time) and its spent and paid within
 * [startTs, endTs), plus the entries whose card isn't known.
 *
 * Owed = `opening_due` + purchases − payments and refunds since `opening_at` (all
 * of them when it isn't set). An account that isn't typed Credit Card is still
 * listed while it has card entries, so no entry is counted without being shown.
 */
export async function getCardsOverview(startTs: number, endTs: number): Promise<CardsOverview> {
  const db = await getDb();
  const month = [startTs, endTs, startTs, endTs];
  const rows = await db.getAllAsync<
    BalanceRow & {
      id: string;
      bank: string;
      last4: string;
      type: AccountType | null;
      label: string | null;
      opening_due: number;
    }
  >(
    `SELECT a.id, a.bank, a.last4, a.type, a.label, a.opening_due,
            ${balance(`CASE WHEN a.opening_at IS NULL OR t.timestamp > a.opening_at THEN ${NET} ELSE 0 END`)}
       FROM accounts a
       LEFT JOIN transactions t ON t.account_id = a.id AND t.on_card = 1
      GROUP BY a.id
     HAVING a.type = 'CREDIT_CARD' OR entries > 0
      ORDER BY a.opening_due + net DESC, a.bank COLLATE NOCASE ASC, a.last4 ASC`,
    month
  );
  const cards: CardSummary[] = rows.map((r) => ({
    id: r.id,
    bank: r.bank,
    last4: r.last4,
    type: r.type,
    label: r.label,
    owed: exact(r.opening_due + r.net),
    spent: r.spent,
    paid: r.paid,
  }));

  const loose = await db.getFirstAsync<BalanceRow>(
    `SELECT ${balance()} FROM transactions t WHERE t.on_card = 1 AND t.account_id IS NULL`,
    month
  );
  const unassigned = {
    count: loose?.entries ?? 0,
    owed: exact(loose?.net ?? 0),
    spent: loose?.spent ?? 0,
    paid: loose?.paid ?? 0,
  };

  return {
    cards,
    unassigned,
    owed: exact(cards.reduce((sum, c) => sum + c.owed, unassigned.owed)),
  };
}

/**
 * "Set what I owe now": the card owes `owed` (negative when overpaid) as of
 * `at`. The bank's figure already holds every earlier purchase, so one that is
 * only added later, from review say, doesn't count twice.
 */
export async function setCardOwed(
  accountId: string,
  owed: number,
  at = Date.now()
): Promise<void> {
  const db = await getDb();
  await db.runAsync("UPDATE accounts SET opening_due = ?, opening_at = ? WHERE id = ?", [
    owed,
    at,
    accountId,
  ]);
}

/** Puts an entry with no known card on one. */
export async function assignCard(txId: string, accountId: string): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    "UPDATE transactions SET account_id = ?, on_card = 1, updated_at = ? WHERE id = ?",
    [accountId, Date.now(), txId]
  );
}

// --- Bill payments -------------------------------------------------------------

/** A bill's bank debit and the card's "payment received" can be days apart. */
const BILL_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;

/** `p` is a payment the card received (not a refund); `d` is a bank debit near it. */
const IS_PAYMENT = `p.on_card = 1 AND p.type = 'CREDIT'
  AND NOT EXISTS (SELECT 1 FROM raw_messages m WHERE m.id = p.raw_message_id
                     AND m.matched_rule IN (${CARD_REFUND_RULE_IDS.map((id) => `'${id}'`).join(", ")}))`;
const IS_DEBIT_NEAR = `d.on_card = 0 AND d.transfer_person_id IS NULL AND d.type = 'DEBIT' AND d.profile_id = p.profile_id
  AND ABS(d.amount - p.amount) < 0.005 AND ABS(d.timestamp - p.timestamp) <= ${BILL_WINDOW_MS}`;

/**
 * Labels the bank debit that paid a card's bill "Card bill", once both sides are
 * recorded (`txId` is whichever came last). Only when a single debit fits the
 * payment and it has no category; otherwise it is left for the user. It never
 * changes a total.
 */
export async function labelCardBill(txId: string): Promise<void> {
  const db = await getDb();
  const payments = await db.getAllAsync<{ id: string }>(
    `SELECT p.id FROM transactions p
      WHERE ${IS_PAYMENT}
        AND (p.id = ? OR EXISTS (SELECT 1 FROM transactions d WHERE d.id = ? AND ${IS_DEBIT_NEAR}))`,
    [txId, txId]
  );
  if (!payments.length) return;
  const categoryId = await getCategoryIdByName(CARD_BILL_CATEGORY);
  if (!categoryId) return; // the user removed or renamed it

  for (const payment of payments) {
    const debits = await db.getAllAsync<{ id: string; category_id: string | null }>(
      `SELECT d.id, d.category_id FROM transactions p JOIN transactions d ON ${IS_DEBIT_NEAR}
        WHERE p.id = ?`,
      [payment.id]
    );
    if (debits.length !== 1 || debits[0].category_id) continue;
    await db.runAsync("UPDATE transactions SET category_id = ?, updated_at = ? WHERE id = ?", [
      categoryId,
      Date.now(),
      debits[0].id,
    ]);
  }
}

// --- One-time notice after the update --------------------------------------------

export interface CardsNotice {
  /** Past entries the update moved to the Cards tab. */
  moved: number;
  /** Accounts whose card messages don't say credit or debit, and have no type. */
  unknownCards: Pick<Account, "id" | "bank" | "last4" | "label">[];
  /** Bill payments the user had excluded from totals. */
  excludedBills: string[];
}

/** What the update changed and what still needs an answer; null when there is nothing. */
export async function getCardsNotice(): Promise<CardsNotice | null> {
  const stored = await kvGet(CARDS_NOTICE_KEY);
  if (stored === null) return null;
  const db = await getDb();

  const messages = await db.getAllAsync<{
    id: string;
    bank: string;
    last4: string;
    label: string | null;
    matched_rule: string | null;
    body: string;
  }>(
    `SELECT a.id, a.bank, a.last4, a.label, m.matched_rule, m.body
       FROM accounts a
       JOIN transactions t ON t.account_id = a.id
       JOIN raw_messages m ON m.id = t.raw_message_id
      WHERE a.type IS NULL`
  );
  const unknown = new Map<string, CardsNotice["unknownCards"][number]>();
  for (const { matched_rule, body, ...account } of messages) {
    if (cardSignal(matched_rule, body) === "unsure") unknown.set(account.id, account);
  }

  const excluded = await db.getAllAsync<{ id: string; note: string | null; paid: number }>(
    `SELECT d.id, d.note,
            EXISTS (SELECT 1 FROM transactions p WHERE ${IS_PAYMENT} AND ${IS_DEBIT_NEAR}) AS paid
       FROM transactions d
      WHERE d.excluded = 1 AND d.on_card = 0 AND d.type = 'DEBIT'`
  );

  const notice: CardsNotice = {
    moved: Number(stored) || 0,
    unknownCards: [...unknown.values()],
    excludedBills: excluded.filter((r) => r.paid || isCardBillPayee(r.note)).map((r) => r.id),
  };
  if (notice.moved || notice.unknownCards.length || notice.excludedBills.length) return notice;
  await dismissCardsNotice(); // nothing to say, so stop looking
  return null;
}

export async function dismissCardsNotice(): Promise<void> {
  await kvDelete(CARDS_NOTICE_KEY);
}

/** Counts the given bill payments in totals again (the notice's one tap). */
export async function countBillsAgain(txIds: string[]): Promise<void> {
  const db = await getDb();
  const now = Date.now();
  await db.withTransactionAsync(async () => {
    for (const id of txIds) {
      await db.runAsync("UPDATE transactions SET excluded = 0, updated_at = ? WHERE id = ?", [
        now,
        id,
      ]);
    }
  });
}
