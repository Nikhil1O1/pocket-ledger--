/// <reference types="jest" />
import { CARDS_NOTICE_KEY } from "@/db/cardBackfill";
import { LATEST_VERSION, migrate } from "@/db/migrations";
import {
  SCHEMA_V1,
  SCHEMA_V2,
  SCHEMA_V3,
  SCHEMA_V4,
  SCHEMA_V5,
  SCHEMA_V6,
  SCHEMA_V7,
  SCHEMA_V8_ALLOWLIST_CHANNEL,
  SCHEMA_V8_RAW_MESSAGES,
  SCHEMA_V8_RULES_CHANNEL,
  SCHEMA_V8_TX_REF,
} from "@/db/schema.sql";
import { openNodeDb as open, type NodeDb } from "./nodeSqlite";

const all = (raw: NodeDb, sql: string) =>
  raw.prepare(sql).all() as Record<string, unknown>[];

/** A v7 database holding one SMS that was committed as a transaction. */
function seedV7(raw: NodeDb): void {
  for (const sql of [SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4, SCHEMA_V5, SCHEMA_V6, SCHEMA_V7]) {
    raw.exec(sql);
  }
  raw.exec("PRAGMA user_version = 7");
  raw.exec(`
    INSERT INTO profiles (id, name, is_default, created_at) VALUES ('p1', 'Me', 1, 0);
    INSERT INTO raw_messages (id, source, sender, body, received_at, hash, status, parsed_json, transaction_id, created_at)
      VALUES ('m1', 'sms-on-open', 'VM-HDFCBK', 'Rs.100 debited', 1000, 'h1', 'PENDING', '{"amount":100}', NULL, 1000),
             ('m2', 'sms-on-open', 'VM-HDFCBK', 'Rs.200 debited', 2000, 'h2', 'IGNORED', NULL, NULL, 2000);
    INSERT INTO transactions (id, profile_id, amount, type, timestamp, created_at, updated_at, source, raw_message_id)
      VALUES ('t1', 'p1', 100, 'DEBIT', 1000, 1000, 1000, 'AUTO', 'm1');
    UPDATE raw_messages SET status = 'COMMITTED', transaction_id = 't1' WHERE id = 'm1';
    INSERT INTO sender_allowlist (id, pattern, label, enabled) VALUES ('a1', '*HDFCBK', 'HDFC Bank', 1);
    INSERT INTO parsing_rules (id, label, body_pattern, created_at) VALUES ('r1', 'Rule', 'x', 0);
  `);
}

/** A v8 database with one entry per way a past card entry can be told apart. */
function seedV8(raw: NodeDb): void {
  for (const sql of [SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4, SCHEMA_V5, SCHEMA_V6, SCHEMA_V7]) {
    raw.exec(sql);
  }
  raw.exec("PRAGMA foreign_keys = OFF");
  for (const sql of [
    SCHEMA_V8_RAW_MESSAGES,
    SCHEMA_V8_ALLOWLIST_CHANNEL,
    SCHEMA_V8_RULES_CHANNEL,
    SCHEMA_V8_TX_REF,
  ]) {
    raw.exec(sql);
  }
  raw.exec("PRAGMA foreign_keys = ON; PRAGMA user_version = 8");
  raw.exec(`
    INSERT INTO profiles (id, name, is_default, created_at) VALUES ('p1', 'Me', 1, 0);
    INSERT INTO accounts (id, bank, bank_key, last4, type, created_at) VALUES
      ('icici', 'ICICI Bank', 'icici bank', '7777', NULL, 0),
      ('hdfc', 'HDFC Bank', 'hdfc bank', '4321', NULL, 0),
      ('fed', 'Federal Bank', 'federal bank', '3456', NULL, 0),
      ('typed', 'Axis Bank', 'axis bank', '0818', 'CREDIT_CARD', 0),
      ('wallet', 'SBI', 'sbi', '1234', 'WALLET', 0);
  `);
  const tx = (id: string, account: string | null, over = "'DEBIT', 0") =>
    raw.exec(`INSERT INTO transactions
      (id, profile_id, amount, type, excluded, timestamp, created_at, updated_at, source, account_id)
      VALUES ('${id}', 'p1', 100, ${over}, 1000, 1000, 1000, 'AUTO', ${account ? `'${account}'` : "NULL"})`);
  const message = (id: string, rule: string, body: string, txId: string, status = "COMMITTED") => {
    raw.exec(`INSERT INTO raw_messages
      (id, source, sender, body, received_at, hash, status, matched_rule, transaction_id, created_at)
      VALUES ('${id}', 'sms-on-open', 'X', '${body}', 1000, 'h-${id}', '${status}', '${rule}', '${txId}', 1000)`);
    if (status === "COMMITTED") raw.exec(`UPDATE transactions SET raw_message_id = '${id}' WHERE id = '${txId}'`);
  };

  tx("card-rule", "icici");
  message("m1", "icici-card-spent-v1", "INR 100 spent using ICICI Bank Card XX7777", "card-rule");
  tx("payment", "icici", "'CREDIT', 1");
  message("m2", "icici-cc-payment-received-v1", "Payment of Rs 100 has been received", "payment");
  tx("same-account", "icici"); // added by hand on the same card
  tx("mixed-credit", null);
  message("m3", "federal-card-spend-v1", "spent on your Federal Bank Credit Card XX9747", "mixed-credit");
  tx("mixed-debit", "fed");
  message("m4", "federal-card-spend-v1", "spent on your Federal Bank Debit Card XX3456. Avl limit INR 1", "mixed-debit");
  tx("mixed-unsure", "hdfc");
  message("m5", "hdfc-card-spent-v1", "Spent Rs.100 On HDFC Bank Card 4321 At ZOMATO", "mixed-unsure");
  tx("typed-account", "typed");
  tx("typed-otherwise", "wallet");
  message("m6", "sbi-credit-card-spend-v1", "spent on your SBI Credit Card ending 1234", "typed-otherwise");
  tx("gateway", null); // the gateway's SMS came first, the card's was its duplicate
  message("m7", "upi-generic-v1", "Rs.100 paid to SHOP", "gateway");
  message("m8", "axis-cc-spend-v1", "Spent INR 100 Axis Bank Card no. XX0818", "gateway", "DUPLICATE");
  tx("bank-debit", null);
  message("m9", "hdfc-upi-sent-v1", "Sent Rs.100 From HDFC Bank A/C *6789 To CRED Club", "bank-debit");
  tx("by-hand", null);
}

describe("migrate", () => {
  it("builds a fresh database up to the latest version", async () => {
    const { raw, db } = open();
    await migrate(db);
    const v = raw.prepare("PRAGMA user_version").get() as { user_version: number };
    expect(v.user_version).toBe(LATEST_VERSION);
    expect(LATEST_VERSION).toBe(10);
    const cols = all(raw, "PRAGMA table_info(raw_messages)").map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(["channel", "subject", "duplicate_of"]));
  });

  it("v7 → v8 keeps rows and the transaction ↔ message links", async () => {
    const { raw, db } = open();
    seedV7(raw);
    await migrate(db);

    const msgs = all(raw, "SELECT id, channel, status, transaction_id, duplicate_of FROM raw_messages ORDER BY id");
    expect(msgs).toEqual([
      { id: "m1", channel: "SMS", status: "COMMITTED", transaction_id: "t1", duplicate_of: null },
      { id: "m2", channel: "SMS", status: "IGNORED", transaction_id: null, duplicate_of: null },
    ]);
    // The drop of the old table must not have nulled the transaction's link.
    expect(all(raw, "SELECT raw_message_id, ref FROM transactions")).toEqual([
      { raw_message_id: "m1", ref: null },
    ]);
    expect(all(raw, "SELECT channel FROM sender_allowlist")).toEqual([{ channel: "SMS" }]);
    expect(all(raw, "SELECT channel FROM parsing_rules")).toEqual([{ channel: "SMS" }]);
    expect(all(raw, "PRAGMA foreign_key_check")).toEqual([]);
    expect((raw.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys).toBe(1);
  });

  it("v8 accepts DUPLICATE rows and still enforces the links", async () => {
    const { raw, db } = open();
    seedV7(raw);
    await migrate(db);

    raw.exec(`INSERT INTO raw_messages (id, source, channel, sender, subject, body, received_at, hash, status, transaction_id, duplicate_of, created_at)
      VALUES ('m3', 'email-imap', 'EMAIL', 'alerts@hdfcbank.bank.in', 'A payment', 'Rs. 100 debited', 1100, 'h3', 'DUPLICATE', 't1', NULL, 1100)`);
    expect(() =>
      raw.exec(`INSERT INTO raw_messages (id, source, sender, body, received_at, hash, status, created_at)
        VALUES ('m4', 'sms-on-open', 'X', 'y', 1, 'h4', 'BOGUS', 1)`)
    ).toThrow();

    // Deleting the transaction still clears every link to it (FK action intact).
    raw.exec("DELETE FROM transactions WHERE id = 't1'");
    expect(all(raw, "SELECT id, transaction_id FROM raw_messages WHERE id IN ('m1','m3') ORDER BY id")).toEqual([
      { id: "m1", transaction_id: null },
      { id: "m3", transaction_id: null },
    ]);
  });

  it("is a no-op when run again", async () => {
    const { raw, db } = open();
    seedV7(raw);
    await migrate(db);
    await migrate(db);
    expect(all(raw, "SELECT COUNT(*) AS n FROM raw_messages")).toEqual([{ n: 2 }]);
  });
});

describe("v8 → v9: past card entries", () => {
  const CARD_SIDE = [
    "card-rule",
    "gateway",
    "mixed-credit",
    "payment",
    "same-account",
    "typed-account",
    "typed-otherwise",
  ];
  const cardSide = (raw: NodeDb) =>
    all(raw, "SELECT id FROM transactions WHERE on_card = 1 ORDER BY id").map((r) => r.id);

  it("moves what is certainly a credit card's, and nothing else", async () => {
    const { raw, db } = open();
    seedV8(raw);
    await migrate(db);
    expect(cardSide(raw)).toEqual(CARD_SIDE);
    // Still on the bank side: a debit card, a card that doesn't say, a bank debit.
    expect(
      all(raw, "SELECT id FROM transactions WHERE on_card = 0 ORDER BY id").map((r) => r.id)
    ).toEqual(["bank-debit", "by-hand", "mixed-debit", "mixed-unsure"]);
  });

  it("types only the accounts it is sure of and that had no type", async () => {
    const { raw, db } = open();
    seedV8(raw);
    await migrate(db);
    expect(all(raw, "SELECT id, type, opening_due FROM accounts ORDER BY id")).toEqual([
      { id: "fed", type: null, opening_due: 0 },
      { id: "hdfc", type: null, opening_due: 0 },
      { id: "icici", type: "CREDIT_CARD", opening_due: 0 },
      { id: "typed", type: "CREDIT_CARD", opening_due: 0 },
      { id: "wallet", type: "WALLET", opening_due: 0 },
    ]);
  });

  it("keeps the message links and what was excluded, and counts the move", async () => {
    const { raw, db } = open();
    seedV8(raw);
    const links = "SELECT id, raw_message_id, excluded FROM transactions ORDER BY id";
    const messages = "SELECT id, status, transaction_id FROM raw_messages ORDER BY id";
    const before = [all(raw, links), all(raw, messages)];
    await migrate(db);
    expect([all(raw, links), all(raw, messages)]).toEqual(before);
    expect(all(raw, "PRAGMA foreign_key_check")).toEqual([]);
    expect(all(raw, `SELECT value FROM app_kv WHERE key = '${CARDS_NOTICE_KEY}'`)).toEqual([
      { value: String(CARD_SIDE.length) },
    ]);
  });

  it("leaves a bank account alone when CRED's message was once merged into its credit", async () => {
    const { raw, db } = open();
    seedV8(raw);
    raw.exec(`
      INSERT INTO accounts (id, bank, bank_key, last4, type, created_at) VALUES ('salary', 'HDFC Bank', 'hdfc bank', '6789', NULL, 0);
      INSERT INTO transactions (id, profile_id, amount, type, timestamp, created_at, updated_at, source, account_id) VALUES
        ('pay', 'p1', 50000, 'CREDIT', 1000, 1000, 1000, 'AUTO', 'salary'),
        ('merged', 'p1', 2000, 'CREDIT', 1000, 1000, 1000, 'AUTO', 'salary');
      INSERT INTO raw_messages (id, source, sender, body, received_at, hash, status, matched_rule, transaction_id, created_at) VALUES
        ('b1', 'sms-on-open', 'AD-HDFCBK', 'Rs.2000 credited to A/c XX6789', 1000, 'hb1', 'COMMITTED', 'hdfc-credit-alert-v1', 'merged', 1000),
        ('b2', 'sms-on-open', 'AX-CRED-S', 'credited towards your ICICI Bank Credit Card', 1000, 'hb2', 'DUPLICATE', 'cred-payment-v1', 'merged', 1000);
      UPDATE transactions SET raw_message_id = 'b1' WHERE id = 'merged';`);
    await migrate(db);
    expect(cardSide(raw)).toEqual(CARD_SIDE);
    expect(all(raw, "SELECT type FROM accounts WHERE id = 'salary'")).toEqual([{ type: null }]);
  });

  it("changes nothing when it runs again", async () => {
    const { raw, db } = open();
    seedV8(raw);
    await migrate(db);
    // Even if the version was never written, as after a crash.
    raw.exec("PRAGMA user_version = 8");
    await migrate(db);
    expect(cardSide(raw)).toEqual(CARD_SIDE);
    expect(all(raw, "SELECT COUNT(*) AS n FROM accounts WHERE type = 'CREDIT_CARD'")).toEqual([{ n: 2 }]);
  });

  it("has nothing to announce on a fresh database", async () => {
    const { raw, db } = open();
    await migrate(db);
    expect(all(raw, "SELECT key FROM app_kv")).toEqual([]);
  });
});

describe("v9 → v10", () => {
  it("adds running balances without touching what is there, and can run twice", async () => {
    const { raw, db } = open();
    seedV8(raw);
    await migrate(db);
    raw.exec(`
      DROP INDEX idx_tx_transfer; DROP TABLE person_payees;
      ALTER TABLE transactions DROP COLUMN transfer_person_id;
      PRAGMA user_version = 9`);
    const before = all(raw, "SELECT * FROM transactions ORDER BY id");
    await migrate(db);
    raw.exec("PRAGMA user_version = 9");
    await migrate(db);
    expect(all(raw, "SELECT * FROM transactions ORDER BY id")).toEqual(
      before.map((t) => ({ ...t, transfer_person_id: null }))
    );
    expect(all(raw, "PRAGMA foreign_key_check")).toEqual([]);
    expect(all(raw, "SELECT * FROM person_payees")).toEqual([]);
  });
});
