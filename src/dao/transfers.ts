import { getDb } from "@/db/client";
import { getOwnName, nameKey } from "@/ingestion/selfTransfer";
import { toPaise, toRupees } from "@/lib/split";
import { payeeNameKey, runningBalances } from "@/lib/transfers";
import type {
  ParsedMessage,
  PayeeKey,
  Person,
  PersonBalance,
  TransferEntry,
  TxType,
} from "@/types";

/**
 * Running balances: payments to and from someone that should cancel out
 * (`transactions.transfer_person_id`). They count toward no total, and are kept
 * apart from splits. Not scoped to a profile or a month: money that hasn't come
 * back doesn't reset.
 */

/** Rows that may join a balance: bank side, not split, not a split's payback. */
const LINKABLE = `t.on_card = 0 AND t.reimbursement = 0
  AND NOT EXISTS (SELECT 1 FROM transaction_splits s WHERE s.transaction_id = t.id)`;

/** What identifies the other party in a message: their UPI ID, their full name. */
async function keysOf(parsed: ParsedMessage | null): Promise<PayeeKey[]> {
  if (!parsed) return [];
  const keys: PayeeKey[] = [];
  const upi = parsed.upiId?.trim().toLowerCase();
  if (upi) keys.push({ kind: "UPI", key: upi });
  const name = payeeNameKey(parsed.merchant);
  // My own name is on transfers between my accounts, whoever else is involved.
  if (name && name !== nameKey(await getOwnName())) keys.push({ kind: "NAME", key: name });
  return keys;
}

function parse(json: string | null): ParsedMessage | null {
  if (!json) return null;
  try {
    return JSON.parse(json) as ParsedMessage;
  } catch {
    return null;
  }
}

const sameKey = (a: PayeeKey, b: PayeeKey) => a.kind === b.kind && a.key === b.key;

export interface LinkResult {
  /** What later payments will be recognised by; empty when nothing can be. */
  learned: PayeeKey[];
  /** The part of `learned` this link taught, for `undoLink`. */
  added: PayeeKey[];
  /** Earlier unlinked payments with the same party. */
  earlier: string[];
}

/**
 * Puts a payment on someone's balance and remembers who it was with, so later
 * payments join by themselves. False when the entry is a card's, split, or a
 * split's payback: those are already accounted for elsewhere.
 */
export async function linkTransfer(txId: string, personId: string): Promise<LinkResult | null> {
  const db = await getDb();
  const done = await db.runAsync(
    `UPDATE transactions AS t SET transfer_person_id = ?, updated_at = ?
      WHERE t.id = ? AND ${LINKABLE}`,
    [personId, Date.now(), txId]
  );
  if (!done.changes) return null;

  const messages = await db.getAllAsync<{ parsed_json: string | null }>(
    "SELECT parsed_json FROM raw_messages WHERE transaction_id = ?",
    [txId]
  );
  const learned: PayeeKey[] = [];
  for (const m of messages) {
    for (const k of await keysOf(parse(m.parsed_json))) {
      if (!learned.some((l) => sameKey(l, k))) learned.push(k);
    }
  }
  const added: PayeeKey[] = [];
  for (const k of learned) {
    const known = await db.getFirstAsync<{ person_id: string }>(
      "SELECT person_id FROM person_payees WHERE kind = ? AND key = ?",
      [k.kind, k.key]
    );
    if (known?.person_id === personId) continue;
    added.push(k);
    await db.runAsync(
      `INSERT INTO person_payees (kind, key, person_id, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (kind, key) DO UPDATE SET person_id = excluded.person_id`,
      [k.kind, k.key, personId, Date.now()]
    );
  }
  return { learned, added, earlier: learned.length ? await findEarlier(learned) : [] };
}

async function findEarlier(keys: PayeeKey[]): Promise<string[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<{ id: string; parsed_json: string | null }>(
    `SELECT t.id, m.parsed_json FROM transactions t
       JOIN raw_messages m ON m.transaction_id = t.id
      WHERE t.transfer_person_id IS NULL AND m.parsed_json IS NOT NULL AND ${LINKABLE}
      ORDER BY t.timestamp ASC`
  );
  const ids = new Set<string>();
  for (const r of rows) {
    if ((await keysOf(parse(r.parsed_json))).some((k) => keys.some((l) => sameKey(k, l)))) {
      ids.add(r.id);
    }
  }
  return [...ids];
}

/** Puts several payments on a balance at once, without learning from them. */
export async function linkMany(txIds: string[], personId: string): Promise<void> {
  const db = await getDb();
  await db.withTransactionAsync(async () => {
    for (const id of txIds) {
      await db.runAsync(
        `UPDATE transactions AS t SET transfer_person_id = ?, updated_at = ?
          WHERE t.id = ? AND ${LINKABLE}`,
        [personId, Date.now(), id]
      );
    }
  });
}

/** Takes one payment off a balance; it counts in totals again. */
export async function unlinkTransfer(txId: string): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    "UPDATE transactions SET transfer_person_id = NULL, updated_at = ? WHERE id = ?",
    [Date.now(), txId]
  );
}

/**
 * Links a payment the app has just recorded when it is with someone it knows.
 * The UPI ID decides; the name only when no UPI ID is known. An entry the user
 * has already changed is left alone.
 */
export async function autoLinkTransfer(
  txId: string,
  parsed: ParsedMessage | null
): Promise<void> {
  const db = await getDb();
  for (const k of await keysOf(parsed)) {
    const row = await db.getFirstAsync<{ person_id: string }>(
      "SELECT person_id FROM person_payees WHERE kind = ? AND key = ?",
      [k.kind, k.key]
    );
    if (!row) continue;
    await db.runAsync(
      `UPDATE transactions AS t SET transfer_person_id = ?
        WHERE t.id = ? AND t.transfer_person_id IS NULL AND t.updated_at = t.created_at
          AND ${LINKABLE}`,
      [row.person_id, txId]
    );
    return;
  }
}

/** Reverses `linkTransfer`, along with what it taught. */
export async function undoLink(txId: string, { added }: LinkResult): Promise<void> {
  await unlinkTransfer(txId);
  for (const k of added) await forgetPayee(k);
}

/** Everyone with a running balance, biggest open balance first, settled last. */
export async function listBalances(): Promise<PersonBalance[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<{
    id: string;
    name: string;
    phone: string | null;
    note: string | null;
    created_at: number;
    entries: number;
    sent: number;
    received: number;
    last_at: number | null;
  }>(
    `SELECT p.*, COUNT(t.id) AS entries, MAX(t.timestamp) AS last_at,
            COALESCE(SUM(CASE WHEN t.type = 'DEBIT'  THEN t.amount END), 0) AS sent,
            COALESCE(SUM(CASE WHEN t.type = 'CREDIT' THEN t.amount END), 0) AS received
       FROM people p
       LEFT JOIN transactions t ON t.transfer_person_id = p.id
      GROUP BY p.id
     HAVING entries > 0 OR EXISTS (SELECT 1 FROM person_payees k WHERE k.person_id = p.id)`
  );
  return rows
    .map((r) => {
      const person: Person = {
        id: r.id,
        name: r.name,
        phone: r.phone,
        note: r.note,
        createdAt: r.created_at,
      };
      return {
        ...person,
        entries: r.entries,
        sent: r.sent,
        received: r.received,
        balance: toRupees(toPaise(r.sent) - toPaise(r.received)),
        lastAt: r.last_at,
      };
    })
    .sort(
      (a, b) => Math.abs(b.balance) - Math.abs(a.balance) || a.name.localeCompare(b.name)
    );
}

/** One person's payments, newest first, each with the balance it left. */
export async function getTransferEntries(personId: string): Promise<TransferEntry[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<{
    id: string;
    type: TxType;
    amount: number;
    note: string | null;
    timestamp: number;
  }>(
    `SELECT id, type, amount, note, timestamp FROM transactions
      WHERE transfer_person_id = ? ORDER BY timestamp ASC, created_at ASC, id ASC`,
    [personId]
  );
  const after = runningBalances(rows);
  return rows.map((r, i) => ({ ...r, balanceAfter: after[i] })).reverse();
}

/** What a person's payments are recognised by. */
export async function listPayees(personId: string): Promise<PayeeKey[]> {
  const db = await getDb();
  return db.getAllAsync<PayeeKey>(
    "SELECT kind, key FROM person_payees WHERE person_id = ? ORDER BY kind DESC, key ASC",
    [personId]
  );
}

/** Stops recognising a UPI ID or name; payments already on the balance stay. */
export async function forgetPayee({ kind, key }: PayeeKey): Promise<void> {
  const db = await getDb();
  await db.runAsync("DELETE FROM person_payees WHERE kind = ? AND key = ?", [kind, key]);
}

/** Ends a running balance: its payments count in totals again, none join by themselves. */
export async function stopTracking(personId: string): Promise<void> {
  const db = await getDb();
  await db.withTransactionAsync(async () => {
    await db.runAsync("DELETE FROM person_payees WHERE person_id = ?", [personId]);
    await db.runAsync(
      "UPDATE transactions SET transfer_person_id = NULL, updated_at = ? WHERE transfer_person_id = ?",
      [Date.now(), personId]
    );
  });
}
