/// <reference types="jest" />
import type { SQLiteDatabase } from "expo-sqlite";
import { openAppDb } from "@/db/__tests__/appDb";
import type { NodeDb } from "@/db/__tests__/nodeSqlite";
import { listAccounts, updateAccount } from "@/dao/accounts";
import { getCardsOverview } from "@/dao/cards";
import { getMonthlyTotals, getSpendByCategory } from "@/dao/stats";
import { ensureEmailRuleSeeds } from "@/db/seedEmailRules";
import { ensureEmailSenderSeeds } from "@/db/seedEmailSenders";
import { processBatch } from "@/ingestion/queue";
import type { IncomingMessage } from "@/ingestion/types";
import { monthBounds } from "@/lib/date";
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
