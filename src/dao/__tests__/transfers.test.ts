/// <reference types="jest" />
import type { SQLiteDatabase } from "expo-sqlite";
import { openAppDb } from "@/db/__tests__/appDb";
import type { NodeDb } from "@/db/__tests__/nodeSqlite";
import { getCardsOverview } from "@/dao/cards";
import { importTransactions } from "@/dao/import";
import { deletePersonAndRebalance, findOrCreatePerson, listPeopleWithStats } from "@/dao/people";
import { listReimbursementCandidates, saveSplit, setReimbursement } from "@/dao/splits";
import { findBatchSuggestion } from "@/dao/suggestions";
import { getMonthlyTotals, getSpendByCategory } from "@/dao/stats";
import {
  createTransaction,
  fetchTransactionsWithTags,
  getAllTransactionsForExport,
  updateTransaction,
} from "@/dao/transactions";
import {
  forgetPayee,
  getTransferEntries,
  linkMany,
  linkTransfer,
  listBalances,
  listPayees,
  stopTracking,
  undoLink,
  unlinkTransfer,
} from "@/dao/transfers";
import { commitReviewed } from "@/features/review/commitReviewed";
import { getRawMessage } from "@/dao/rawMessages";
import { processBatch } from "@/ingestion/queue";
import type { IncomingMessage } from "@/ingestion/types";
import { buildCSV } from "@/lib/csv";
import { parseImportCsv } from "@/lib/csvImport";
import { countedNet } from "@/lib/totals";
import { payeeNameKey, runningBalances } from "@/lib/transfers";
import type { TxType } from "@/types";

let mockDb: SQLiteDatabase;
let raw: NodeDb;
let mockSeq = 0;
jest.mock("@/db/client", () => ({ getDb: async () => mockDb }));
jest.mock("@/lib/id", () => ({ newId: () => `id${++mockSeq}` }));

let profileId: string;
const at = (day: number, h = 10) => new Date(2026, 1, day, h).getTime();
const MONTH = [new Date(2026, 1, 1).getTime(), new Date(2026, 2, 1).getTime()] as const;

beforeEach(async () => {
  mockSeq = 0;
  ({ raw, db: mockDb } = await openAppDb());
  raw.exec("INSERT OR REPLACE INTO app_kv (key, value) VALUES ('automation:needApproval', '0')");
  profileId = (raw.prepare("SELECT id FROM profiles").get() as { id: string }).id;
});

const totals = () => getMonthlyTotals(profileId, ...MONTH);
const manual = (type: TxType, amount: number, day: number, extra = {}) =>
  createTransaction({
    profileId, categoryId: null, amount, type, timestamp: at(day), note: null, tagNames: [], ...extra,
  });

let ref = 603600000000;
const sent = (id: string, day: number, to = "RAHUL SHARMA", amount = "5000.00"): IncomingMessage => ({
  id, source: "sms-on-open", sender: "AD-HDFCBK-S", receivedAt: at(day),
  body: `Sent Rs.${amount}\nFrom HDFC Bank A/C *6789\nTo ${to}\nOn 0${day}/02/26\nRef ${++ref}\nNot You?`,
});
const got = (id: string, day: number, vpa = "rahul.s@okaxis", amount = "5000.00"): IncomingMessage => ({
  id, source: "sms-on-open", sender: "AD-HDFCBK-S", receivedAt: at(day),
  body: `Credit Alert!\nRs.${amount} credited to HDFC Bank A/c XX6789 on 0${day}-02-26 from VPA ${vpa} (UPI ${++ref})`,
});
const txOf = (message: string) =>
  (raw.prepare("SELECT transaction_id AS id FROM raw_messages WHERE id = ?").get(message) as { id: string }).id;

describe("money sent to someone and sent back", () => {
  it("settles at zero, and is neither spending nor income", async () => {
    const rahul = await findOrCreatePerson("Rahul");
    await processBatch([sent("s1", 2), got("g1", 5)]);
    expect(await totals()).toMatchObject({ income: 5000, expense: 5000 });

    await linkTransfer(txOf("s1"), rahul.id);
    expect(await listBalances()).toMatchObject([{ name: "Rahul", sent: 5000, received: 0, balance: 5000 }]);
    await linkTransfer(txOf("g1"), rahul.id);
    expect(await listBalances()).toMatchObject([{ sent: 5000, received: 5000, balance: 0, entries: 2 }]);

    expect(await totals()).toEqual({ income: 0, expense: 0, net: 0 });
    expect(await getSpendByCategory(profileId, ...MONTH)).toEqual([]);
    const ledger = await fetchTransactionsWithTags({ onCard: false });
    expect(ledger.map((t) => [t.transferPersonName, countedNet(t)])).toEqual([["Rahul", 0], ["Rahul", 0]]);
  });

  it("adds later payments both ways by themselves once each side was picked", async () => {
    const rahul = await findOrCreatePerson("Rahul");
    await processBatch([sent("s1", 2), got("g1", 3)]);
    expect((await linkTransfer(txOf("s1"), rahul.id))!.learned).toEqual([{ kind: "NAME", key: "RAHUL SHARMA" }]);
    expect((await linkTransfer(txOf("g1"), rahul.id))!.learned).toEqual([{ kind: "UPI", key: "rahul.s@okaxis" }]);

    await processBatch([sent("s2", 4, "Mr Rahul Sharma", "700.00"), sent("other", 4, "PRIYA NAIR", "90.00")]);
    await processBatch([got("g2", 6, "RAHUL.S@okaxis", "300.00")]);
    expect(await listBalances()).toMatchObject([{ sent: 5700, received: 5300, balance: 400, entries: 4 }]);
    expect(await totals()).toMatchObject({ income: 0, expense: 90 });
  });

  it("adds one confirmed in Review too", async () => {
    const rahul = await findOrCreatePerson("Rahul");
    await processBatch([sent("s1", 2)]);
    await linkTransfer(txOf("s1"), rahul.id);
    raw.exec("UPDATE app_kv SET value = '1' WHERE key = 'automation:needApproval'");
    await processBatch([sent("s2", 4, "RAHUL SHARMA", "250.00")]);
    await commitReviewed((await getRawMessage("s2"))!, {
      profileId, categoryId: null, amount: 250, type: "DEBIT", timestamp: at(4), note: "x", tagNames: [],
    });
    expect(await listBalances()).toMatchObject([{ balance: 5250 }]);
  });

  it("offers earlier payments with the same party, and adds them only when told", async () => {
    const rahul = await findOrCreatePerson("Rahul");
    await processBatch([sent("s1", 2), sent("s2", 3, "RAHUL SHARMA", "10.00"), sent("no", 3, "PRIYA NAIR", "9.00"), sent("s3", 4, "RAHUL SHARMA", "20.00")]);
    const { earlier } = (await linkTransfer(txOf("s3"), rahul.id))!;
    expect(earlier).toEqual([txOf("s1"), txOf("s2")]);
    expect(await listBalances()).toMatchObject([{ balance: 20 }]);
    await linkMany(earlier, rahul.id);
    expect(await listBalances()).toMatchObject([{ balance: 5030, entries: 3 }]);
  });

  it("shows what was left after each payment, and when I owe them", async () => {
    const p = (await findOrCreatePerson("Asha")).id;
    await manual("DEBIT", 100.1, 1, { transferPersonId: p });
    await manual("DEBIT", 200.2, 2, { transferPersonId: p });
    await manual("CREDIT", 300.3, 3, { transferPersonId: p });
    await manual("CREDIT", 50, 4, { transferPersonId: p });
    expect((await getTransferEntries(p)).map((e) => e.balanceAfter)).toEqual([-50, 0, 300.3, 100.1]);
    expect(await listBalances()).toMatchObject([{ balance: -50 }]);
  });
});

describe("taking payments off a balance", () => {
  it("undoes a link with what it taught, but not what was known before", async () => {
    const p = (await findOrCreatePerson("Rahul")).id;
    await processBatch([sent("s1", 2), sent("s2", 3, "RAHUL SHARMA", "10.00")]);
    const first = (await linkTransfer(txOf("s1"), p))!;
    const second = (await linkTransfer(txOf("s2"), p))!;
    await undoLink(txOf("s2"), second);
    expect(await listPayees(p)).toHaveLength(1);
    await undoLink(txOf("s1"), first);
    expect(await listPayees(p)).toEqual([]);
    expect(await totals()).toMatchObject({ expense: 5010 });
  });

  it("counts them again", async () => {
    const p = (await findOrCreatePerson("Rahul")).id;
    await processBatch([sent("s1", 2)]);
    await linkTransfer(txOf("s1"), p);
    await unlinkTransfer(txOf("s1"));
    expect(await totals()).toMatchObject({ expense: 5000 });
  });

  it("stops recognising a forgotten name but keeps what is there", async () => {
    const p = (await findOrCreatePerson("Rahul")).id;
    await processBatch([sent("s1", 2)]);
    await linkTransfer(txOf("s1"), p);
    await forgetPayee((await listPayees(p))[0]);
    await processBatch([sent("s2", 4, "RAHUL SHARMA", "1.00")]);
    expect(await listBalances()).toMatchObject([{ balance: 5000, entries: 1 }]);
  });

  it("ends when tracking stops or the person is deleted", async () => {
    const p = (await findOrCreatePerson("Rahul")).id;
    await processBatch([sent("s1", 2)]);
    await linkTransfer(txOf("s1"), p);
    await stopTracking(p);
    expect(await listBalances()).toEqual([]);
    expect(await totals()).toMatchObject({ expense: 5000 });

    await linkTransfer(txOf("s1"), p);
    await deletePersonAndRebalance(p);
    expect(await totals()).toMatchObject({ expense: 5000 });
    await processBatch([sent("s2", 4, "RAHUL SHARMA", "1.00")]);
    expect(await listBalances()).toEqual([]);
  });
});

describe("kept apart from splits and cards", () => {
  it("refuses split entries, paybacks and card entries, and can't be split itself", async () => {
    const p = (await findOrCreatePerson("Rahul")).id;
    const split = await manual("DEBIT", 100, 1);
    await saveSplit(split, 50, [{ personId: p, name: "Rahul", amount: 50 }]);
    const payback = await manual("CREDIT", 50, 2);
    await setReimbursement(payback, true);
    const card = await manual("DEBIT", 70, 3, { onCard: true });
    for (const id of [split, payback, card]) expect(await linkTransfer(id, p)).toBeNull();
    expect(await listBalances()).toEqual([]);
    expect(await listPeopleWithStats()).toMatchObject([{ outstanding: 50, transferCount: 0 }]);

    const transfer = await manual("DEBIT", 30, 4);
    await linkTransfer(transfer, p);
    await expect(saveSplit(transfer, 10, [{ personId: p, name: "Rahul", amount: 20 }])).rejects.toThrow();
    expect(await listPeopleWithStats()).toMatchObject([{ outstanding: 50, transferCount: 1 }]);
  });

  it("isn't offered as a split's payback", async () => {
    const p = (await findOrCreatePerson("Rahul")).id;
    const tx = await createTransaction({
      profileId, categoryId: null, amount: 40, type: "CREDIT", timestamp: Date.now() - 1000, note: null, tagNames: [],
    });
    expect(await listReimbursementCandidates()).toHaveLength(1);
    await linkTransfer(tx, p);
    expect(await listReimbursementCandidates()).toEqual([]);
  });

  it("is never labelled as a card's bill", async () => {
    const p = (await findOrCreatePerson("Rahul")).id;
    await processBatch([sent("s1", 2)]);
    await linkTransfer(txOf("s1"), p);
    await processBatch([{
      id: "bill", source: "sms-on-open", sender: "VM-ICICIT", receivedAt: at(3),
      body: "Payment of Rs 5,000.00 has been received on your ICICI Bank Credit Card XX7777 through Bharat Bill Payment System on 03-FEB-26.",
    }]);
    expect((await getCardsOverview(...MONTH)).cards).toMatchObject([{ paid: 5000 }]);
    const label = raw.prepare(
      "SELECT c.name FROM transactions t LEFT JOIN categories c ON c.id = t.category_id WHERE t.id = ?"
    ).get(txOf("s1")) as { name: string | null };
    expect(label.name).not.toBe("Card bill");
  });
});

it("keeps the balance when an entry is edited", async () => {
  const p = (await findOrCreatePerson("Rahul")).id;
  const tx = await manual("DEBIT", 100, 1, { transferPersonId: p });
  await updateTransaction(tx, {
    profileId, categoryId: null, amount: 120, type: "DEBIT", timestamp: at(1), note: "x", tagNames: [],
  });
  expect(await listBalances()).toMatchObject([{ balance: 120 }]);
});

it("doesn't ask for a category for a running balance", async () => {
  const p = (await findOrCreatePerson("Rahul")).id;
  const recent = { timestamp: Date.now() - 1000, note: "Rahul Sharma" };
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push(await manual("DEBIT", 10, 1, recent));
  raw.exec("UPDATE transactions SET source = 'AUTO'");
  expect(await findBatchSuggestion()).toMatchObject({ count: 3 });
  await linkMany(ids, p);
  expect(await findBatchSuggestion()).toBeNull();
});

it("survives a CSV export and import", async () => {
  const p = (await findOrCreatePerson("Rahul")).id;
  await manual("DEBIT", 100, 1, { transferPersonId: p });
  await manual("DEBIT", 7, 1);
  const csv = buildCSV(await getAllTransactionsForExport(profileId), "Me");
  raw.exec("DELETE FROM transactions; DELETE FROM people");
  await importTransactions(parseImportCsv(csv).rows, { profileId, skipDuplicates: true });
  expect(await listBalances()).toMatchObject([{ name: "Rahul", balance: 100 }]);
  expect(await totals()).toMatchObject({ expense: 7 });
});

describe("payeeNameKey", () => {
  it.each([
    ["Mr. Rahul  Sharma", "RAHUL SHARMA"],
    ["RAHUL", null],
    ["R S", null],
    ["rahul.s@okaxis", null],
    ["NEFT Transfer", null],
    ["Mobile Banking Transfer", null],
    ["Standing Instruction", null],
    ["", null],
    [null, null],
  ])("%s → %s", (name, key) => expect(payeeNameKey(name)).toBe(key));
});

it("adds up without float dust", () => {
  expect(runningBalances([
    { type: "DEBIT", amount: 0.1 }, { type: "DEBIT", amount: 0.2 }, { type: "CREDIT", amount: 0.3 },
  ])).toEqual([0.1, 0.3, 0]);
});
