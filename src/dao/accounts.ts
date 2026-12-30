import type { SQLiteDatabase } from "expo-sqlite";
import { getDb } from "@/db/client";
import { newId } from "@/lib/id";
import type { Account, AccountType } from "@/types";

interface AccountRow {
  id: string;
  bank: string;
  bank_key: string;
  last4: string;
  type: AccountType | null;
  label: string | null;
  opening_due: number;
  created_at: number;
}

const map = (r: AccountRow): Account => ({
  id: r.id,
  bank: r.bank,
  bankKey: r.bank_key,
  last4: r.last4,
  type: r.type,
  label: r.label,
  openingDue: r.opening_due,
  createdAt: r.created_at,
});

export interface AccountWithCount extends Account {
  txCount: number;
}

export async function listAccounts(): Promise<AccountWithCount[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<AccountRow & { tx_count: number }>(
    `SELECT a.*, (SELECT COUNT(*) FROM transactions t WHERE t.account_id = a.id) AS tx_count
       FROM accounts a
      ORDER BY a.bank COLLATE NOCASE ASC, a.last4 ASC`
  );
  return rows.map((r) => ({ ...map(r), txCount: r.tx_count }));
}

export async function getAccount(id: string): Promise<Account | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<AccountRow>(
    "SELECT * FROM accounts WHERE id = ?",
    [id]
  );
  return row ? map(row) : null;
}

const keyOf = (bank: string) => bank.trim().toLowerCase();

/**
 * Finds the account for (bank, last4), creating it if absent. Returns the id and
 * whether it was newly created (drives the "new account detected" nudge).
 */
export async function resolveOrCreateAccount(
  bank: string,
  last4: string
): Promise<{ id: string; isNew: boolean }> {
  const db = await getDb();
  const bankKey = keyOf(bank);
  const l4 = last4.trim();

  const existing = await db.getFirstAsync<{ id: string }>(
    "SELECT id FROM accounts WHERE bank_key = ? AND last4 = ?",
    [bankKey, l4]
  );
  if (existing) return { id: existing.id, isNew: false };

  const id = newId();
  await db.runAsync(
    `INSERT OR IGNORE INTO accounts (id, bank, bank_key, last4, type, label, created_at)
     VALUES (?, ?, ?, ?, NULL, NULL, ?)`,
    [id, bank.trim(), bankKey, l4, Date.now()]
  );
  // Re-read in case a concurrent insert won the UNIQUE race.
  const row = await db.getFirstAsync<{ id: string }>(
    "SELECT id FROM accounts WHERE bank_key = ? AND last4 = ?",
    [bankKey, l4]
  );
  return { id: row?.id ?? id, isNew: row?.id === id };
}

export interface AccountInput {
  bank: string;
  last4: string;
  type: AccountType | null;
  label: string | null;
}

/** Manual creation: resolve (dedupes against an existing account) then set type/label. */
export async function createAccount(input: AccountInput): Promise<string> {
  const { id } = await resolveOrCreateAccount(input.bank, input.last4);
  await updateAccount(id, { type: input.type, label: input.label });
  return id;
}

/** Changing the type to or from Credit Card moves the account's entries with it. */
export async function updateAccount(
  id: string,
  patch: { type: AccountType | null; label: string | null }
): Promise<void> {
  const db = await getDb();
  await db.withTransactionAsync(async () => {
    const before = await db.getFirstAsync<{ type: AccountType | null }>(
      "SELECT type FROM accounts WHERE id = ?",
      [id]
    );
    await db.runAsync("UPDATE accounts SET type = ?, label = ? WHERE id = ?", [
      patch.type,
      patch.label?.trim() || null,
      id,
    ]);
    const wasCard = before?.type === "CREDIT_CARD";
    const isCard = patch.type === "CREDIT_CARD";
    if (wasCard !== isCard) await moveEntries(db, id, isCard);
  });
}

/**
 * Remembers whether an account is a credit card once a message, or the user's
 * answer in review, has said so, which is what makes each card a one-time
 * question. "No" is stored as Other. A type that is already set stays. Returns
 * whether this set it, for undo.
 */
export async function learnAccountSide(id: string, onCard: boolean): Promise<boolean> {
  const db = await getDb();
  let learned = false;
  await db.withTransactionAsync(async () => {
    const { changes } = await db.runAsync(
      "UPDATE accounts SET type = ? WHERE id = ? AND type IS NULL",
      [onCard ? "CREDIT_CARD" : "OTHER", id]
    );
    learned = changes > 0;
    if (learned && onCard) await moveEntries(db, id, true);
  });
  return learned;
}

/** Undoes `learnAccountSide`: the type is unset and the entries go back. */
export async function forgetAccountSide(id: string): Promise<void> {
  const db = await getDb();
  await db.withTransactionAsync(async () => {
    await db.runAsync("UPDATE accounts SET type = NULL WHERE id = ?", [id]);
    await moveEntries(db, id, false);
  });
}

async function moveEntries(db: SQLiteDatabase, id: string, onCard: boolean): Promise<void> {
  await db.runAsync(
    "UPDATE transactions SET on_card = ?, updated_at = ? WHERE account_id = ? AND on_card <> ?",
    [onCard ? 1 : 0, Date.now(), id, onCard ? 1 : 0]
  );
}

export async function deleteAccount(id: string): Promise<void> {
  const db = await getDb();
  // transactions.account_id is ON DELETE SET NULL, so rows are kept, just
  // unlinked. on_card stays too: a deleted card's entries don't return to Home.
  await db.runAsync("DELETE FROM accounts WHERE id = ?", [id]);
}

/** The type of the account a message would go to, or null if it's new or unset. */
export async function getAccountType(
  bank: string,
  last4: string
): Promise<AccountType | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ type: AccountType | null }>(
    "SELECT type FROM accounts WHERE bank_key = ? AND last4 = ?",
    [keyOf(bank), last4.trim()]
  );
  return row?.type ?? null;
}

export async function countAccounts(): Promise<number> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ n: number }>(
    "SELECT COUNT(*) AS n FROM accounts"
  );
  return row?.n ?? 0;
}
