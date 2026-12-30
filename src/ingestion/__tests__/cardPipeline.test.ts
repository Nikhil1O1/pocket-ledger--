/// <reference types="jest" />
import type { SQLiteDatabase } from "expo-sqlite";
import { openAppDb } from "@/db/__tests__/appDb";
import type { NodeDb } from "@/db/__tests__/nodeSqlite";
import { listAccounts, updateAccount } from "@/dao/accounts";
import { getCardsOverview } from "@/dao/cards";
import { getRawMessage, parsedFromMessage } from "@/dao/rawMessages";
import { getMonthlyTotals, getSpendByCategory } from "@/dao/stats";
import { createTransaction } from "@/dao/transactions";
import { ensureEmailRuleSeeds } from "@/db/seedEmailRules";
import { ensureEmailSenderSeeds } from "@/db/seedEmailSenders";
import { commitReviewed, undoReviewed } from "@/features/review/commitReviewed";
import { onCardFor } from "@/ingestion/cardSide";
import { processBatch } from "@/ingestion/queue";
import type { IncomingMessage } from "@/ingestion/types";
import { monthBounds } from "@/lib/date";
import type { TransactionInput } from "@/types";
import { loadFixture } from "../email/__tests__/fixtures";

/**
 * Credit card messages through the real pipeline, on a database set up like the
 * app's (every seeded sender and rule), with auto-add on.
 */
let mockDb: SQLiteDatabase;
let raw: NodeDb;
let mockSeq = 0;
jest.mock("@/db/client", () => ({ getDb: async () => mockDb }));
jest.mock("@/lib/id", () => ({ newId: () => `id${++mockSeq}` }));

const JAN = new Date(2026, 0, 15);
const FEB = new Date(2026, 1, 15);
const DEC = new Date(2026, 11, 15);
const at = (month: number, day: number, h = 10, m = 0) =>
  new Date(2026, month - 1, day, h, m).getTime();

let profileId: string;

beforeEach(async () => {
  mockSeq = 0;
  ({ raw, db: mockDb } = await openAppDb());
  await ensureEmailSenderSeeds();
  await ensureEmailRuleSeeds();
  raw.exec("INSERT OR REPLACE INTO app_kv (key, value) VALUES ('automation:needApproval', '0')");
  profileId = (raw.prepare("SELECT id FROM profiles").get() as { id: string }).id;
});

const rows = (sql: string) => raw.prepare(sql).all() as Record<string, unknown>[];
const statusOf = (id: string) =>
  (raw.prepare("SELECT status FROM raw_messages WHERE id = ?").get(id) as { status: string }).status;
const totals = (month: Date) => {
  const { start, end } = monthBounds(month);
  return getMonthlyTotals(profileId, start, end);
};
const cards = (month: Date) => {
  const { start, end } = monthBounds(month);
  return getCardsOverview(start, end);
};
const categories = async (month: Date) => {
  const { start, end } = monthBounds(month);
  return (await getSpendByCategory(profileId, start, end)).map((c) => [c.name, c.total]);
};

const sms = (id: string, sender: string, body: string, receivedAt: number): IncomingMessage => ({
  id,
  source: "sms-on-open",
  sender,
  body,
  receivedAt,
});

const PURCHASE = sms(
  "purchase",
  "VM-ICICIT",
  "INR 2,000.00 spent using ICICI Bank Card XX7777 on 22-Jan-26 on AMAZON PAY IN E. Avl Limit: INR 1,50,000.00. If not you, call 1800 2662",
  at(1, 22)
);
const BILL_DEBIT = sms(
  "debit",
  "AD-HDFCBK-S",
  "Sent Rs.2000.00\nFrom HDFC Bank A/C *6789\nTo CRED Club\nOn 05/02/26\nRef 603612345678\nNot You?",
  at(2, 5)
);
const PAYMENT_RECEIVED = sms(
  "received",
  "VM-ICICIT",
  "Payment of Rs 2,000.00 has been received on your ICICI Bank Credit Card XX7777 through Bharat Bill Payment System on 05-FEB-26.",
  at(2, 5, 10, 5)
);

describe("a purchase in January, its bill paid in February", () => {
  it("counts once, in the month the bill is paid", async () => {
    await processBatch([PURCHASE]);
    expect(await totals(JAN)).toMatchObject({ income: 0, expense: 0 });
    expect(await cards(JAN)).toMatchObject({
      owed: 2000,
      cards: [{ bank: "ICICI Bank", last4: "7777", type: "CREDIT_CARD", owed: 2000, spent: 2000, paid: 0 }],
    });

    await processBatch([BILL_DEBIT]);
    await processBatch([PAYMENT_RECEIVED]);
    expect(rows("SELECT status, COUNT(*) AS n FROM raw_messages GROUP BY status")).toEqual([
      { status: "COMMITTED", n: 3 },
    ]);
    expect(await totals(JAN)).toMatchObject({ income: 0, expense: 0 });
    expect(await totals(FEB)).toMatchObject({ income: 0, expense: 2000 });
    expect(await categories(FEB)).toEqual([["Card bill", 2000]]);
    expect(await cards(FEB)).toMatchObject({ owed: 0, cards: [{ owed: 0, spent: 0, paid: 2000 }] });
  });

  it("labels the debit whichever side arrives last, and leaves a named category alone", async () => {
    const plain = { ...BILL_DEBIT, body: BILL_DEBIT.body.replace("CRED Club", "R SHARMA") };
    await processBatch([PAYMENT_RECEIVED]);
    await processBatch([plain]);
    expect(await categories(FEB)).toEqual([["Card bill", 2000]]);

    raw.exec("DELETE FROM transactions; DELETE FROM raw_messages");
    await processBatch([plain]);
    raw.exec("UPDATE transactions SET category_id = (SELECT id FROM categories WHERE name = 'Food')");
    const before = await categories(FEB);
    await processBatch([PAYMENT_RECEIVED]);
    expect(await categories(FEB)).toEqual(before);
  });

  it("doesn't guess between two debits of the same amount", async () => {
    const plain = (id: string, ref: string, day: number) => ({
      ...BILL_DEBIT,
      id,
      body: BILL_DEBIT.body.replace("CRED Club", "R SHARMA").replace("603612345678", ref),
      receivedAt: at(2, day),
    });
    await processBatch([plain("d1", "603612345601", 4)]);
    await processBatch([plain("d2", "603612345602", 5)]);
    await processBatch([PAYMENT_RECEIVED]);
    expect(rows("SELECT COUNT(*) AS n FROM transactions WHERE type = 'DEBIT'")).toEqual([{ n: 2 }]);
    expect((await categories(FEB)).map(([name]) => name)).not.toContain("Card bill");
  });

  it("keeps a refund out of income", async () => {
    await processBatch([
      sms("s1", "AD-HDFCBK", "Refund initiated: Amt: Rs.500.00 on HDFC Bank Credit Card 4321. Not you? Call 18002586161", at(2, 9)),
    ]);
    expect(statusOf("s1")).toBe("COMMITTED");
    expect(await totals(FEB)).toMatchObject({ income: 0, expense: 0 });
    expect(await cards(FEB)).toMatchObject({ owed: -500, cards: [{ paid: 500 }] });
  });
});

describe("one card payment, several messages", () => {
  const mail = loadFixture("I3-icici-cc-payment-received.eml"); // ₹2,000 on 7777, 2 December
  const bySms = sms(
    "sms",
    "VM-ICICIT",
    "Payment of Rs 2,000.00 has been received on your ICICI Bank Credit Card XX7777 on 02-DEC-26.",
    at(12, 2, 9)
  );
  const byEmail: IncomingMessage = {
    id: "email",
    source: "email-imap",
    sender: mail.sender,
    subject: mail.subject,
    body: mail.text,
    receivedAt: mail.date, // two days later
  };
  const byCred = sms(
    "cred",
    "AX-CRED-S",
    "Payment of Rs. 2,000 has been successfully credited towards your ICICI Bank Credit Card. Your payment was settled in 2 seconds - CRED",
    at(12, 2, 8)
  );

  it("records the bank's SMS and its email, days apart, once", async () => {
    await processBatch([bySms]);
    await processBatch([byEmail]);
    expect(statusOf("email")).toBe("DUPLICATE");
    expect(await cards(DEC)).toMatchObject({ owed: -2000, cards: [{ paid: 2000 }] });
  });

  it("asks about CRED's message, which doesn't name the card", async () => {
    await processBatch([bySms]);
    await processBatch([byCred]);
    expect(statusOf("cred")).toBe("PENDING");
    expect(await cards(DEC)).toMatchObject({ owed: -2000, unassigned: { count: 0 } });
  });

  it("records two payments when the same sender reports two", async () => {
    await processBatch([bySms]);
    await processBatch([{ ...bySms, id: "again", receivedAt: at(12, 3, 9) }]);
    expect(await cards(DEC)).toMatchObject({ cards: [{ paid: 4000 }] });
  });

  it("never merges it with money a bank account received", async () => {
    await processBatch([
      sms("salary", "AD-HDFCBK-S", "Credit Alert!\nRs.2000.00 credited to HDFC Bank A/c XX6789 on 02-12-26 from VPA jane@okaxis (UPI 612345678901)", at(12, 2, 9)),
    ]);
    await processBatch([bySms]);
    expect(rows("SELECT on_card, COUNT(*) AS n FROM transactions GROUP BY on_card ORDER BY on_card")).toEqual([
      { on_card: 0, n: 1 },
      { on_card: 1, n: 1 },
    ]);
    expect(await totals(DEC)).toMatchObject({ income: 2000 });
  });
});

describe("a card that doesn't say credit or debit", () => {
  const spend = (id: string, day: number) =>
    sms(id, "AD-HDFCBK", `Spent Rs.245.50 On HDFC Bank Card 4321 At ZOMATO On 2026-02-0${day}:21:00:24.Not You?`, at(2, day, 21));
  const setType = async (type: "CREDIT_CARD" | "OTHER") => {
    raw.exec("INSERT INTO accounts (id, bank, bank_key, last4, created_at) VALUES ('hdfc', 'HDFC Bank', 'hdfc bank', '4321', 0)");
    await updateAccount("hdfc", { type, label: null });
  };

  it("waits in review even with auto-add on", async () => {
    await processBatch([spend("s1", 3)]);
    expect(statusOf("s1")).toBe("PENDING");
    expect(rows("SELECT id FROM transactions")).toEqual([]);
  });

  it("is added by itself once the account says credit card", async () => {
    await setType("CREDIT_CARD");
    await processBatch([spend("s1", 3)]);
    expect(await cards(FEB)).toMatchObject({ owed: 245.5 });
    expect(await totals(FEB)).toMatchObject({ expense: 0 });
  });

  it("counts as spending once the account says it isn't one", async () => {
    await setType("OTHER");
    await processBatch([spend("s1", 3)]);
    expect(await cards(FEB)).toMatchObject({ owed: 0, cards: [] });
    expect(await totals(FEB)).toMatchObject({ expense: 245.5 });
  });
});

describe("accounts learned from card messages", () => {
  it("types a new card Credit Card, but never changes a type that is set", async () => {
    await processBatch([PURCHASE]);
    const [account] = await listAccounts();
    expect(account).toMatchObject({ last4: "7777", type: "CREDIT_CARD" });

    await updateAccount(account.id, { type: "WALLET", label: null });
    await processBatch([{ ...PAYMENT_RECEIVED }]);
    expect((await listAccounts())[0].type).toBe("WALLET");
  });
});

describe("a payment gateway's SMS before the card's own", () => {
  const gateway = sms("gw", "VM-CSHFRE", "Payment INR 245.50 confirmed for order #abc_123 on Zomato", at(2, 5));
  const card = sms(
    "card",
    "AD-HDFCBK",
    "Spent Rs.245.50 On HDFC Bank Card 4321 At ZOMATO On 2026-02-05:10:00:10.Not You?",
    at(2, 5) + 10_000
  );
  const hdfc = (type: "CREDIT_CARD" | "OTHER" | null) =>
    raw.exec(`INSERT INTO accounts (id, bank, bank_key, last4, type, created_at)
      VALUES ('hdfc', 'HDFC Bank', 'hdfc bank', '4321', ${type ? `'${type}'` : "NULL"}, 0)`);
  const needApproval = () => raw.exec("UPDATE app_kv SET value = '1' WHERE key = 'automation:needApproval'");

  it("is one card purchase, in either order", async () => {
    for (const order of [[gateway, card], [card, { ...gateway, receivedAt: at(2, 5) + 20_000 }]]) {
      raw.exec("DELETE FROM transactions; DELETE FROM raw_messages; DELETE FROM accounts");
      hdfc("CREDIT_CARD");
      for (const m of order) await processBatch([m]);
      expect(rows("SELECT on_card, account_id FROM transactions")).toEqual([{ on_card: 1, account_id: "hdfc" }]);
      expect(await totals(FEB)).toMatchObject({ expense: 0 });
      expect(await cards(FEB)).toMatchObject({ owed: 245.5 });
    }
  });

  it("stays on Home when the account isn't a credit card", async () => {
    hdfc("OTHER");
    await processBatch([gateway]);
    await processBatch([card]);
    expect(await totals(FEB)).toMatchObject({ expense: 245.5 });
    expect(await cards(FEB)).toMatchObject({ owed: 0 });
  });

  it("goes back to review when only the user can say", async () => {
    await processBatch([gateway]);
    await processBatch([card]);
    expect(rows("SELECT id FROM transactions")).toEqual([]);
    expect(statusOf("gw")).toBe("PENDING");
    expect(statusOf("card")).toBe("DUPLICATE");
    const message = (await getRawMessage("gw"))!;
    const parsed = parsedFromMessage(message)!;
    expect(parsed).toMatchObject({ card: "unsure", accountLast4: "4321" });
    expect(await onCardFor(message, parsed)).toBeNull();

    // The answer goes to the bank's account, not to one named after the gateway.
    await commitReviewed(message, { ...REVIEWED(), amount: 245.5, onCard: true });
    expect(await listAccounts()).toMatchObject([{ bank: "HDFC Bank", last4: "4321", type: "CREDIT_CARD" }]);
    expect(await cards(FEB)).toMatchObject({ owed: 245.5 });
  });

  it("leaves an entry the user has changed where it is", async () => {
    await processBatch([gateway]);
    raw.exec("UPDATE transactions SET note = 'Dinner', updated_at = created_at + 1");
    await processBatch([card]);
    expect(rows("SELECT note, account_id IS NOT NULL AS linked FROM transactions")).toEqual([
      { note: "Dinner", linked: 1 },
    ]);
  });

  it("doesn't undo an entry the user added in review", async () => {
    needApproval();
    await processBatch([gateway]);
    await commitReviewed((await getRawMessage("gw"))!, { ...REVIEWED(), amount: 245.5, note: "Dinner" });
    raw.exec("UPDATE transactions SET created_at = created_at + 60000, updated_at = updated_at + 60000");
    raw.exec("UPDATE app_kv SET value = '0' WHERE key = 'automation:needApproval'");
    await processBatch([card]);
    expect(rows("SELECT note FROM transactions")).toEqual([{ note: "Dinner" }]);
  });

  it("doesn't ask again about an entry already on the card side", async () => {
    await processBatch([gateway]);
    raw.exec("UPDATE transactions SET on_card = 1");
    await processBatch([card]);
    expect(rows("SELECT on_card FROM transactions")).toEqual([{ on_card: 1 }]);
    expect(statusOf("gw")).toBe("COMMITTED");
  });

  it("keeps the card question when the first message is still waiting", async () => {
    needApproval();
    await processBatch([gateway]);
    await processBatch([card]);
    let message = (await getRawMessage("gw"))!;
    expect(await onCardFor(message, parsedFromMessage(message)!)).toBeNull();
    hdfc("CREDIT_CARD");
    message = (await getRawMessage("gw"))!;
    expect(await onCardFor(message, parsedFromMessage(message)!)).toBe(true);
  });
});

/** What the review card hands over; the side is the user's answer. */
const REVIEWED = (): TransactionInput => ({
  profileId,
  categoryId: null,
  amount: 2000,
  type: "DEBIT",
  timestamp: at(2, 5),
  note: null,
  tagNames: [],
});

describe("answers in review", () => {
  const bill = sms("bill", "AD-HDFCBK", "Rs.2,000 debited from A/c XX6789 towards Credit Card payment", at(2, 5));
  const cardSpend = sms(
    "spend",
    "AD-HDFCBK",
    "Spent Rs.245.50 On HDFC Bank Card 4321 At ZOMATO On 2026-02-03:21:00:24.Not You?",
    at(2, 3, 21)
  );
  const account = (id: string, last4: string) =>
    raw.exec(`INSERT INTO accounts (id, bank, bank_key, last4, type, created_at)
      VALUES ('${id}', 'HDFC Bank', 'hdfc bank', '${last4}', NULL, 0)`);
  const entry = (over: Partial<TransactionInput>) => createTransaction({ ...REVIEWED(), ...over });

  beforeEach(() => raw.exec("UPDATE app_kv SET value = '1' WHERE key = 'automation:needApproval'"));

  it("reads a bill paid from a bank account as the bank's, without asking", async () => {
    await processBatch([bill]);
    const message = (await getRawMessage("bill"))!;
    expect(await onCardFor(message, parsedFromMessage(message)!)).toBe(false);
  });

  it("never turns a bank account into a card, whatever is answered", async () => {
    account("salary", "6789");
    await entry({ amount: 50000, type: "CREDIT", accountId: "salary" });
    await processBatch([bill]);
    const message = (await getRawMessage("bill"))!;
    const { typed } = await commitReviewed(message, { ...REVIEWED(), onCard: true });
    expect(typed).toBeNull();
    expect(await totals(FEB)).toMatchObject({ income: 50000 });
    expect(rows("SELECT type FROM accounts")).toEqual([{ type: null }]);
  });

  it("undoes only what the answer moved", async () => {
    account("hdfc", "4321");
    const already = await entry({ amount: 100, accountId: "hdfc", onCard: true });
    const bank = await entry({ amount: 60, accountId: "hdfc" });
    await processBatch([cardSpend]);
    const message = (await getRawMessage("spend"))!;
    const { txId, typed } = await commitReviewed(message, { ...REVIEWED(), amount: 245.5, onCard: true });
    expect(await cards(FEB)).toMatchObject({ owed: 405.5 });
    await undoReviewed(message, txId, typed);
    expect(rows("SELECT id, on_card FROM transactions ORDER BY amount")).toEqual([
      { id: bank, on_card: 0 },
      { id: already, on_card: 1 },
    ]);
    expect(rows("SELECT type FROM accounts")).toEqual([{ type: null }]);
    expect(statusOf("spend")).toBe("PENDING");
  });
});

describe("messages that must not be mixed up", () => {
  it("keeps a refund and a bill payment of the same amount", async () => {
    const reversal = loadFixture("I2-icici-cc-reversal.eml");
    const email: IncomingMessage = {
      id: "rev",
      source: "email-imap",
      sender: reversal.sender,
      subject: reversal.subject,
      body: reversal.text,
      receivedAt: reversal.date,
    };
    await processBatch([email]);
    const [refund] = rows("SELECT t.amount, t.timestamp, a.last4 FROM transactions t JOIN accounts a ON a.id = t.account_id");
    raw.exec("DELETE FROM transactions; DELETE FROM raw_messages");
    await processBatch([
      sms("pay", "VM-ICICIT", `Payment of Rs ${refund.amount} has been received on your ICICI Bank Credit Card XX${refund.last4}.`, (refund.timestamp as number) - 86_400_000),
    ]);
    await processBatch([email]);
    expect([statusOf("pay"), statusOf("rev")]).toEqual(["COMMITTED", "COMMITTED"]);
  });

  it("asks about a slice repayment next to another card's payment", async () => {
    const slice = loadFixture("S5-slice-cc-repayment.eml");
    const email: IncomingMessage = {
      id: "slice",
      source: "email-imap",
      sender: slice.sender,
      subject: slice.subject,
      body: slice.text,
      receivedAt: slice.date,
    };
    await processBatch([email]);
    const [{ amount, timestamp }] = rows("SELECT amount, timestamp FROM transactions");
    raw.exec("DELETE FROM transactions; DELETE FROM raw_messages");
    await processBatch([
      sms("icici", "VM-ICICIT", `Payment of Rs ${amount} has been received on your ICICI Bank Credit Card XX7777 through BBPS.`, (timestamp as number) - 300_000),
    ]);
    await processBatch([email]);
    expect([statusOf("icici"), statusOf("slice")]).toEqual(["COMMITTED", "PENDING"]);
  });

  it("asks about a card purchase only the fallback could read", async () => {
    await processBatch([sms("s", "AD-HDFCBK", "Rs.900 spent on your HDFC Bank Card x4321 at SWIGGY on 05-02-2026.", at(2, 5))]);
    expect(statusOf("s")).toBe("PENDING");
    expect(rows("SELECT id FROM transactions")).toEqual([]);
  });

  it("puts an AutoPay charge on a credit card on the card side", async () => {
    await processBatch([
      sms("s", "VM-ICICIT", "Rs.649.00 debited from ICICI Bank Credit Card XX7777 towards AutoPay for Netflix subscription.", at(2, 5)),
    ]);
    expect(await totals(FEB)).toMatchObject({ expense: 0 });
    expect(await cards(FEB)).toMatchObject({ owed: 649 });
  });

  it("doesn't call a card purchase at a CRED shop a card bill", async () => {
    raw.exec("INSERT INTO accounts (id, bank, bank_key, last4, type, created_at) VALUES ('hdfc', 'HDFC Bank', 'hdfc bank', '4321', 'CREDIT_CARD', 0)");
    await processBatch([
      sms("s", "AD-HDFCBK", "Spent Rs.245.50 On HDFC Bank Card 4321 At CRED STORE On 2026-02-05:10:00:10.Not You?", at(2, 5)),
    ]);
    expect(rows("SELECT on_card, c.name FROM transactions t LEFT JOIN categories c ON c.id = t.category_id")).toEqual([
      { on_card: 1, name: null },
    ]);
  });
});
