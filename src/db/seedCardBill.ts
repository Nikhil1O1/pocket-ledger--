import type { SQLiteDatabase } from "expo-sqlite";
import { newId } from "@/lib/id";

/** One-shot flag (see seedV3): a category the user deletes stays deleted. */
const FLAG = "seed:cardBill:done";

/** Category for the bank debit that pays a credit card bill. */
export const CARD_BILL_CATEGORY = "Card bill";

/** Seeds the Card bill category, on new and existing installs alike. */
export async function seedCardBill(db: SQLiteDatabase): Promise<void> {
  const done = await db.getFirstAsync<{ value: string }>(
    "SELECT value FROM app_kv WHERE key = ?",
    [FLAG]
  );
  if (done) return;

  const existing = await db.getFirstAsync<{ id: string }>(
    "SELECT id FROM categories WHERE name = ? COLLATE NOCASE LIMIT 1",
    [CARD_BILL_CATEGORY]
  );
  if (!existing) {
    await db.runAsync(
      "INSERT INTO categories (id, name, color, icon, created_at) VALUES (?, ?, ?, ?, ?)",
      [newId(), CARD_BILL_CATEGORY, "#6D8139", "CreditCard", Date.now()]
    );
  }
  await db.runAsync("INSERT OR REPLACE INTO app_kv (key, value) VALUES (?, ?)", [
    FLAG,
    String(Date.now()),
  ]);
}
