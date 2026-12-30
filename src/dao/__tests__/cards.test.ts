/// <reference types="jest" />
import type { SQLiteDatabase } from "expo-sqlite";
import { deleteAccount, forgetAccountSide, learnAccountSide, updateAccount } from "@/dao/accounts";
import {
  assignCard,
  countBillsAgain,
  dismissCardsNotice,
  getCardsNotice,
  getCardsOverview,
  labelCardBill,
  setCardOwed,
} from "@/dao/cards";
import { importTransactions } from "@/dao/import";
import { findOrCreatePerson } from "@/dao/people";
import {
  listReimbursementCandidates,
  saveSplit,
  setReimbursement,
  settlePerson,
} from "@/dao/splits";
import { getMonthlyTotals } from "@/dao/stats";
import {
  createTransaction,
  fetchTransactionsWithTags,
  getTransaction,
  updateTransaction,
  wipeAllData,
} from "@/dao/transactions";
import { openAppDb } from "@/db/__tests__/appDb";
import type { NodeDb } from "@/db/__tests__/nodeSqlite";
import { CARDS_NOTICE_KEY } from "@/db/cardBackfill";
import { buildCSV } from "@/lib/csv";
import { parseImportCsv } from "@/lib/csvImport";
import { monthBounds } from "@/lib/date";
import { cardNet, countedNet } from "@/lib/totals";
import type { TransactionInput } from "@/types";

let mockDb: SQLiteDatabase;
let raw: NodeDb;
let mockSeq = 0;
jest.mock("@/db/client", () => ({ getDb: async () => mockDb }));
jest.mock("@/lib/id", () => ({ newId: () => `id${++mockSeq}` }));

const DAY = 24 * 60 * 60 * 1000;
const { start, end } = monthBounds(new Date());
/** Mid-month, so a few days either way stay in the month. */
const NOW = start + 14 * DAY;
let profileId: string;

beforeEach(async () => {
  mockSeq = 0;
  ({ raw, db: mockDb } = await openAppDb());
  profileId = (raw.prepare("SELECT id FROM profiles").get() as { id: string }).id;
  raw.exec(`INSERT INTO accounts (id, bank, bank_key, last4, type, created_at) VALUES
    ('card', 'ICICI Bank', 'icici bank', '7777', 'CREDIT_CARD', 0),
    ('bank', 'HDFC Bank', 'hdfc bank', '6789', 'SAVINGS', 0),
    ('new', 'AU Bank', 'au bank', '1111', NULL, 0)`);
});

const add = (over: Partial<TransactionInput> & Pick<TransactionInput, "amount">) =>
  createTransaction({
    profileId,
    categoryId: null,
    type: "DEBIT",
    timestamp: NOW,
    note: null,
    tagNames: [],
    ...over,
  });
const onCard = { onCard: true, accountId: "card" };
const totals = () => getMonthlyTotals(profileId, start, end);
const overview = () => getCardsOverview(start, end);
const scalar = (sql: string) => Object.values(raw.prepare(sql).get() as object)[0];

describe("the two sides", () => {
  it("keeps card entries out of the bank totals, and bank ones out of the cards", async () => {
    await add({ amount: 2000, ...onCard });
    await add({ amount: 500, type: "CREDIT", ...onCard });
    await add({ amount: 300, accountId: "bank" });
    await add({ amount: 1000, type: "CREDIT", accountId: "bank" });

    expect(await totals()).toMatchObject({ income: 1000, expense: 300 });
    expect(await overview()).toMatchObject({
      owed: 1500,
      cards: [{ id: "card", owed: 1500, spent: 2000, paid: 500 }],
      unassigned: { count: 0, owed: 0 },
    });
    const range = { startTs: start, endTs: end };
    expect(await fetchTransactionsWithTags({ ...range, onCard: false })).toHaveLength(2);
    expect(await fetchTransactionsWithTags({ ...range, onCard: true })).toHaveLength(2);
  });

  it("adds up day totals by the same rules as the month's", async () => {
    await add({ amount: 2000, ...onCard });
    await add({ amount: 300 });
    await add({ amount: 100, excluded: true });
    const payback = await add({ amount: 800, type: "CREDIT", reimbursement: true });
    await setReimbursement(payback, true, 500);
    await add({ amount: 70, type: "CREDIT", reimbursement: true });
    const txs = await fetchTransactionsWithTags({});
    const { net } = await totals();
    expect(net).toBe(200);
    expect(txs.reduce((sum, t) => sum + countedNet(t), 0)).toBe(net);
    expect(txs.filter((t) => t.onCard).map(cardNet)).toEqual([-2000]);
  });

  it("owes the full amount of an excluded or split purchase", async () => {
    await add({ amount: 900, excluded: true, ...onCard });
    expect((await overview()).owed).toBe(900);
  });
});

describe("what a card owes", () => {
  it("covers all time, while spent and paid cover the month", async () => {
    await add({ amount: 700, timestamp: start - 1, ...onCard });
    await add({ amount: 200, ...onCard });
    expect((await overview()).cards).toMatchObject([{ owed: 900, spent: 200, paid: 0 }]);
  });

  it("starts from the amount the user sets and moves from there", async () => {
    await add({ amount: 200, ...onCard });
    await setCardOwed("card", 5000, NOW);
    expect((await overview()).owed).toBe(5000);
    await add({ amount: 5000, type: "CREDIT", timestamp: NOW + 1, ...onCard });
    expect((await overview()).owed).toBe(0);
    await setCardOwed("card", 0.3, NOW + 2);
    expect((await overview()).owed).toBe(0.3);
  });

  it("already includes older purchases that are only added later", async () => {
    await setCardOwed("card", 5000, NOW);
    await add({ amount: 300, timestamp: NOW - DAY, ...onCard });
    expect(await overview()).toMatchObject({ owed: 5000, cards: [{ owed: 5000, spent: 300 }] });
    await add({ amount: 40, timestamp: NOW + DAY, ...onCard });
    expect((await overview()).owed).toBe(5040);
  });

  it("can start overpaid", async () => {
    await setCardOwed("card", -500, NOW);
    expect((await overview()).owed).toBe(-500);
  });

  it("lists entries with no known card until one is chosen", async () => {
    const id = await add({ amount: 250, onCard: true });
    expect(await overview()).toMatchObject({
      owed: 250,
      cards: [{ id: "card", owed: 0 }],
      unassigned: { count: 1, owed: 250, spent: 250 },
    });
    expect(await fetchTransactionsWithTags({ onCard: true, accountId: null })).toHaveLength(1);
    await assignCard(id, "card");
    expect(await overview()).toMatchObject({ cards: [{ owed: 250 }], unassigned: { count: 0 } });
  });
});

describe("changing an account", () => {
  it("moves its entries when it becomes, or stops being, a credit card", async () => {
    await add({ amount: 400, accountId: "bank" });
    await updateAccount("bank", { type: "CREDIT_CARD", label: null });
    expect(await totals()).toMatchObject({ expense: 0 });
    expect((await overview()).owed).toBe(400);
    await updateAccount("bank", { type: "CURRENT", label: null });
    expect(await totals()).toMatchObject({ expense: 400 });
    expect((await overview()).owed).toBe(0);
  });

  it("keeps a deleted card's entries out of Home", async () => {
    await add({ amount: 400, ...onCard });
    await deleteAccount("card");
    expect(await totals()).toMatchObject({ expense: 0 });
    expect(await overview()).toMatchObject({ cards: [], unassigned: { count: 1, owed: 400 } });
  });

  it("remembers an answer once, and forgets it on undo", async () => {
    await add({ amount: 400, accountId: "new" });
    expect(await learnAccountSide("bank", true)).toBeNull(); // already typed
    const learned = await learnAccountSide("new", true);
    expect(learned).toMatchObject({ accountId: "new", moved: [expect.any(String)] });
    expect(await totals()).toMatchObject({ expense: 0 });
    await forgetAccountSide(learned!);
    expect(await totals()).toMatchObject({ expense: 400 });
    expect(scalar("SELECT type FROM accounts WHERE id = 'new'")).toBeNull();
    expect(await learnAccountSide("new", false)).toEqual({ accountId: "new", type: "OTHER", moved: [] });
    expect(scalar("SELECT type FROM accounts WHERE id = 'new'")).toBe("OTHER");
  });
});

describe("paybacks for split purchases", () => {
  /** Splits a purchase in half with Asha. */
  const splitHalf = async (amount: number, side: Partial<TransactionInput>, daysAgo: number) => {
    const id = await add({ amount, timestamp: NOW - daysAgo * DAY, ...side });
    const person = await findOrCreatePerson("Asha");
    await saveSplit(id, amount / 2, [{ personId: person.id, name: person.name, amount: amount / 2 }]);
    return person.id;
  };
  const receive = async (personId: string, amount: number) => {
    const { onCards } = await settlePerson(personId, amount);
    const credit = await add({ amount, type: "CREDIT", accountId: "bank" });
    await setReimbursement(credit, true, onCards);
    return credit;
  };

  it("doesn't count one for a bank purchase, which is already down to my share", async () => {
    const asha = await splitHalf(600, { accountId: "bank" }, 1);
    await receive(asha, 300);
    expect(await totals()).toMatchObject({ income: 0, expense: 300 });
  });

  it("counts one for a card purchase, whose bill counts in full", async () => {
    const asha = await splitHalf(1000, onCard, 1);
    await add({ amount: 1000, accountId: "bank" }); // the bill
    await receive(asha, 500);
    expect(await totals()).toMatchObject({ income: 500, expense: 1000, net: -500 });
    expect((await overview()).cards).toMatchObject([{ owed: 1000 }]); // a split doesn't lower it
  });

  it("counts only the card part of a mixed one", async () => {
    await splitHalf(600, { accountId: "bank" }, 2); // oldest, so paid first
    const asha = await splitHalf(1000, onCard, 1);
    const credit = await receive(asha, 700);
    expect(await totals()).toMatchObject({ income: 400, expense: 300 });

    // Editing the payback keeps the part; turning it off drops it.
    const tx = (await getTransaction(credit))!;
    const input = { ...tx, tagNames: [] };
    await updateTransaction(credit, { ...input, amount: 350 });
    expect(await totals()).toMatchObject({ income: 350 });
    await updateTransaction(credit, { ...input, reimbursement: false });
    expect(await totals()).toMatchObject({ income: 700 });
  });

  it("never offers a card's own credits as a payback", async () => {
    await add({ amount: 500, type: "CREDIT", ...onCard });
    const bank = await add({ amount: 500, type: "CREDIT", accountId: "bank" });
    expect((await listReimbursementCandidates()).map((c) => c.id)).toEqual([bank]);
  });
});

describe("CSV", () => {
  it("brings card entries back to the card side", async () => {
    await add({ amount: 2000, note: "Amazon", ...onCard });
    await add({ amount: 300, note: "Tea" });
    const csv = buildCSV(await fetchTransactionsWithTags({}), "Me");
    raw.exec("DELETE FROM transactions");

    const { rows, errors } = parseImportCsv(csv);
    expect(errors).toEqual([]);
    await importTransactions(rows, { profileId, skipDuplicates: true });
    expect(await totals()).toMatchObject({ expense: 300 });
    expect((await overview()).unassigned).toMatchObject({ count: 1, owed: 2000 }); // accounts aren't imported
  });
});

describe("the one-time notice", () => {
  const announce = (moved: number) =>
    raw.exec(`INSERT INTO app_kv (key, value) VALUES ('${CARDS_NOTICE_KEY}', '${moved}')`);

  it("says nothing on a new install", async () => {
    expect(await getCardsNotice()).toBeNull();
  });

  it("goes away for good when there is nothing to say", async () => {
    announce(0);
    expect(await getCardsNotice()).toBeNull();
    expect(scalar(`SELECT COUNT(*) FROM app_kv WHERE key = '${CARDS_NOTICE_KEY}'`)).toBe(0);
  });

  it("lists excluded bill payments and counts them again only when asked", async () => {
    announce(3);
    const cred = await add({ amount: 900, note: "CRED", excluded: true, accountId: "bank" });
    const bill = await add({ amount: 2000, note: "R SHARMA", excluded: true, accountId: "bank" });
    await add({ amount: 2000, type: "CREDIT", ...onCard }); // what `bill` paid
    await add({ amount: 50, note: "Tea", excluded: true });

    const notice = await getCardsNotice();
    expect(notice).toMatchObject({ moved: 3, unknownCards: [] });
    expect(notice!.excludedBills.sort()).toEqual([cred, bill].sort());
    expect(await totals()).toMatchObject({ expense: 0 });

    await countBillsAgain(notice!.excludedBills);
    expect(await totals()).toMatchObject({ expense: 2900 });
    expect((await getCardsNotice())!.excludedBills).toEqual([]);
    await dismissCardsNotice();
    expect(await getCardsNotice()).toBeNull();
  });

  it("asks about an account whose messages don't say what it is", async () => {
    announce(0);
    raw.exec(`INSERT INTO raw_messages (id, source, sender, body, received_at, hash, status, matched_rule, created_at)
      VALUES ('m1', 'sms-on-open', 'AD-AUBANK', 'INR 1,200.00 spent at Amazon on 07-07-2026 on AU Bank Card XX1111.', 0, 'h1', 'COMMITTED', 'au-card-spend-v1', 0)`);
    await createTransaction(
      { profileId, categoryId: null, amount: 1200, type: "DEBIT", timestamp: NOW, note: null, tagNames: [], accountId: "new" },
      { source: "AUTO", rawMessageId: "m1" }
    );
    expect(await getCardsNotice()).toMatchObject({ moved: 0, unknownCards: [{ id: "new", last4: "1111" }] });
    await updateAccount("new", { type: "SAVINGS", label: null });
    expect(await getCardsNotice()).toBeNull();
  });
});

it("wiping all data clears what the cards owed", async () => {
  await setCardOwed("card", 5000);
  await add({ amount: 200, ...onCard });
  await wipeAllData();
  expect(await overview()).toMatchObject({ owed: 0, cards: [{ owed: 0 }] });
});

it("undo leaves an account type the user has set since", async () => {
  raw.exec("UPDATE accounts SET type = NULL WHERE id = 'bank'");
  const entry = await add({ amount: 10, accountId: "bank" });
  const learned = await learnAccountSide("bank", true);
  await updateAccount("bank", { type: "SAVINGS", label: null });
  await updateAccount("bank", { type: "CURRENT", label: null });
  await forgetAccountSide(learned!);
  expect(scalar("SELECT type FROM accounts WHERE id = 'bank'")).toBe("CURRENT");
  expect((await getTransaction(entry))?.onCard).toBe(false);
});

it("undo leaves an entry since put on another card", async () => {
  const entry = await add({ amount: 10, accountId: "new" });
  const learned = await learnAccountSide("new", true);
  await assignCard(entry, "card");
  await forgetAccountSide(learned!);
  expect(await getTransaction(entry)).toMatchObject({ accountId: "card", onCard: true });
});

describe("the Card bill label", () => {
  const bills = () => scalar("SELECT id FROM categories WHERE name = 'Bills'") as string;
  const label = async (id: string) =>
    (await getTransaction(id))?.categoryId === scalar("SELECT id FROM categories WHERE name = 'Card bill'");

  it("leaves an unrelated debit alone when the real bill is already named", async () => {
    await add({ amount: 2000, categoryId: bills(), note: "Bill" });
    const other = await add({ amount: 2000, note: "Rent share" });
    await labelCardBill(await add({ amount: 2000, type: "CREDIT", ...onCard }));
    expect(await label(other)).toBe(false);
  });

  it("still names the only debit that fits", async () => {
    const debit = await add({ amount: 2000 });
    await labelCardBill(await add({ amount: 2000, type: "CREDIT", ...onCard }));
    expect(await label(debit)).toBe(true);
  });
});
