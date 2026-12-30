import type { SQLiteDatabase } from "expo-sqlite";
import { CARD_RULE_IDS, cardSignal, MIXED_RULE_IDS } from "@/ingestion/cardSignal";

/**
 * How many entries the v9 migration moved to the card side. Home shows its
 * one-time notice while this key exists.
 */
export const CARDS_NOTICE_KEY = "cards:moved";

const placeholders = (ids: readonly string[]) => ids.map(() => "?").join(", ");

/** Every transaction a message is attached to: as its source or as a duplicate. */
const TX_OF_MESSAGES = (where: string) => `
  SELECT t.id FROM transactions t JOIN raw_messages m ON m.id = t.raw_message_id WHERE ${where}
  UNION
  SELECT m.transaction_id FROM raw_messages m WHERE m.transaction_id IS NOT NULL AND ${where}`;

/**
 * Moves past credit card entries to the card side (part of migration v9). An
 * entry moves when one of its messages is certainly about a credit card, or
 * when its account is a credit card. Accounts of moved entries become Credit
 * Card if they have no type; a type the user set is never changed.
 */
export async function backfillCardSide(db: SQLiteDatabase): Promise<void> {
  await db.runAsync(
    `UPDATE transactions SET on_card = 1
      WHERE id IN (${TX_OF_MESSAGES(`m.matched_rule IN (${placeholders(CARD_RULE_IDS)})`)})`,
    [...CARD_RULE_IDS, ...CARD_RULE_IDS]
  );

  // Debit and credit cards share these rules: only the text tells them apart.
  const mixed = await db.getAllAsync<{ id: string; matched_rule: string; body: string }>(
    `SELECT id, matched_rule, body FROM raw_messages
      WHERE matched_rule IN (${placeholders(MIXED_RULE_IDS)})`,
    [...MIXED_RULE_IDS]
  );
  for (const m of mixed) {
    if (cardSignal(m.matched_rule, m.body) !== "card") continue;
    await db.runAsync(
      `UPDATE transactions SET on_card = 1 WHERE id IN (${TX_OF_MESSAGES("m.id = ?")})`,
      [m.id, m.id]
    );
  }

  await db.runAsync(
    `UPDATE accounts SET type = 'CREDIT_CARD'
      WHERE type IS NULL
        AND id IN (SELECT account_id FROM transactions WHERE on_card = 1)`
  );
  await db.runAsync(
    `UPDATE transactions SET on_card = 1
      WHERE account_id IN (SELECT id FROM accounts WHERE type = 'CREDIT_CARD')`
  );

  const counts = await db.getFirstAsync<{ total: number; moved: number }>(
    "SELECT COUNT(*) AS total, COALESCE(SUM(on_card), 0) AS moved FROM transactions"
  );
  if (!counts?.total) return; // a fresh install has nothing to announce
  await db.runAsync("INSERT OR REPLACE INTO app_kv (key, value) VALUES (?, ?)", [
    CARDS_NOTICE_KEY,
    String(counts.moved),
  ]);
}
