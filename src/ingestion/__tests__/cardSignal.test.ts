/// <reference types="jest" />
import type { SQLiteDatabase } from "expo-sqlite";
import { openAppDb } from "@/db/__tests__/appDb";
import type { NodeDb } from "@/db/__tests__/nodeSqlite";
import { EMAIL_PARSING_RULES } from "@/db/seedEmailRules";
import {
  CARD_REFUND_RULE_IDS,
  CARD_RULE_IDS,
  cardSignal,
  isCardBillPayee,
  MIXED_RULE_IDS,
  resolveOnCard,
} from "@/ingestion/cardSignal";
import { processBatch } from "@/ingestion/queue";
import type { CardSignal } from "@/types";

let mockDb: SQLiteDatabase;
let raw: NodeDb;
let mockSeq = 0;
jest.mock("@/db/client", () => ({ getDb: async () => mockDb }));
jest.mock("@/lib/id", () => ({ newId: () => `id${++mockSeq}` }));

beforeAll(async () => {
  ({ raw, db: mockDb } = await openAppDb());
});

describe("card rule lists", () => {
  it("only names rules the app ships", () => {
    const ids = new Set([
      ...(raw.prepare("SELECT id FROM parsing_rules").all() as { id: string }[]).map((r) => r.id),
      ...EMAIL_PARSING_RULES.map((r) => r.id),
    ]);
    const listed = [...CARD_RULE_IDS, ...MIXED_RULE_IDS];
    expect(listed.filter((id) => !ids.has(id))).toEqual([]);
    expect(new Set(listed).size).toBe(listed.length);
    expect(CARD_REFUND_RULE_IDS.filter((id) => !CARD_RULE_IDS.includes(id))).toEqual([]);
  });
});

/** Sanitized bank messages from the rule tests: sender, text, rule, side. */
const SAMPLES: [string, string, string, CardSignal][] = [
  // Credit card rules.
  ["VM-ICICIT", "INR 1,494.00 spent using ICICI Bank Card XX8642 on 22-Apr-26 on AMAZON PAY IN E. Avl Limit: INR 1,50,000.00. If not you, call 1800 2662", "icici-card-spent-v1", "card"],
  ["VM-SBICRD", "Rs.500.00 spent on your SBI Credit Card ending 1234 at AMAZON on 07-07-26. Avl limit is Rs.50,000.00", "sbi-credit-card-spend-v1", "card"],
  ["VM-SBICRD", "payment of Rs.5,432.10 received towards your SBI Credit Card ending 9876 on 07-07-26.", "sbi-credit-card-payment-v1", "card"],
  ["VM-AXISBK-S", "Spent INR 131.00\nAxis Bank Card no. XX0818\n05-10-25 09:43:27 IST\nSwiggy\nAvl Limit: INR 100000.00", "axis-cc-spend-v1", "card"],
  ["AX-KOTAKB-S", "Spent Rs.2,500.00 on your Kotak Bank Credit Card XX5236 on 01-Jul-26 at AMAZON. Avl limit: INR 73,733.02", "kotak-card-spend-v1", "card"],
  ["AD-ONECRD-S", "You've spent Rs. 80.00 at Starbucks on card ending 4321", "onecard-spent-v1", "card"],
  ["AD-BOBSMS-S", "INR 1,500.00 spent on your BOBCARD ending 4321 at AMAZON. Avl Lmt: INR 45,000.00", "bob-card-spend-alt-v1", "card"],
  ["JD-SLCBNK-S", "Rs. 268 spent on your credit card xx1357 at Blinkit on 27-Jun-26 (UPI Ref: 512345678912). Not you? - slice", "slice-cc-spent-v1", "card"],
  ["AD-IDFCBK-S", "Transaction Successful! EUR 500.00 spent on your IDFC FIRST Bank Credit Card ending 5678 at ZOMATO on 06-Aug-2025", "idfcfirst-card-spend-v1", "card"],
  ["AD-JTEDGE-T", "Rs. 130.00 debited to your Edge CSB Bank RuPay Credit Card ending 6852 at ZOMATO on 07-07-2026", "jupiter-card-spend-v1", "card"],
  ["AD-UTKSPR", "Spent Rs.250 on SuperCard XX1234 at Amazon on 07-07-2026", "utkarsh-supercard-spend-v1", "card"],
  ["AX-CRED-S", "Payment of Rs. 4,500 has been successfully credited towards your HDFC Bank Credit Card. Your payment was settled in 2 seconds - CRED", "cred-payment-v1", "card"],
  ["AD-HDFCBK", "Refund initiated: Amt: Rs.500.00 on HDFC Bank Credit Card 4321. Not you? Call 18002586161", "hdfc-cc-refund-v1", "card"],
  // Shared rules, settled by the text.
  ["AD-FEDBNK-S", "INR 882.00 spent on your Federal Bank Credit Card XX9747 at AMAZON RETAIL on 07-07-2026.Avl limit INR 50,000.00", "federal-card-spend-v1", "card"],
  ["VM-INDUSB", "INR 550.00 purchase on IndusInd Credit Card 5678 at PVR CINEMAS on 12-12-25", "indusind-card-spend-v1", "card"],
  ["yes_bank_smxdvj2s_agent@rbm.goog", "INR 500.00 spent on YES BANK Card X9753 @UPI_SUNRISE 02-07-2026 07:45:35 pm. Avl Lmt INR 150,000.00. SMS BLKCC 9753 to 9840909000 if not you", "yesbank-card-spend-rcs-v1", "card"],
  // "Avl limit" doesn't make a debit card a credit card.
  ["AD-FEDBNK-S", "INR 199.00 spent on your Federal Bank Debit Card XX3456 at NETFLIX on 05-07-2026.Avl limit INR 1,00,000.00", "federal-card-spend-v1", "bank"],
  ["AD-PNBBNK-S", "Rs. 999.00 spent on PNB Debit Card XX8888 at AMAZON on 08-07-2026. Avl Bal Rs. 15000", "pnb-card-spend-v2", "bank"],
  // Shared rules whose text doesn't say.
  ["AD-HDFCBK", "Spent Rs.245.50 On HDFC Bank Card 4321 At ZOMATO On 2026-06-28:21:00:24.Not You?", "hdfc-card-spent-v1", "unsure"],
  ["AD-HDFCBK", "Rs.199 without OTP/PIN HDFC Bank Card x4321 At NETFLIX On 2026-06-10:09:11:31.Not U? Block&Reissue:Call 18002586161", "hdfc-card-nootp-v1", "unsure"],
  ["AD-AUBANK", "INR 1,200.00 spent at Amazon on 07-07-2026 on AU Bank Card XX1234.", "au-card-spend-v1", "unsure"],
  ["VM-INDUSB", "Rs. 1,500.00 spent on IndusInd Bank Card XX1234 at AMAZON on 07-07-26. Ref 987654321.", "indusind-card-spend-v1", "unsure"],
  ["AD-SIBSMS", "Rs.500.00 spent on card XX1234 at AMAZON on 20-08-25 12:13:23. Bal:Rs.1000.00", "southindian-card-spend-v1", "unsure"],
  // Bank rules, debit cards included.
  ["AX-KOTAKB-S", "Rs. 2,500.00 spent on Kotak Debit Card XX5236 on 01-Jul-26 at FLIPKART. Avl Bal: INR 73,733.02", "kotak-debit-card-spend-v1", "bank"],
  ["VM-SBIINB", "Dear Customer, Rs.500.00 spent by SBI Debit Card X1234 done at AMAZON on 07-07-26. Avl Bal Rs.10,000.00 -SBI", "sbi-debit-card-spend-v1", "bank"],
  ["AD-PNBBNK-S", "A/c no. XX1234 debited Rs 250.00 on 07-07-26 thru card XX9239", "pnb-card-spend-v1", "bank"],
  ["AD-HDFCBK-S", "Sent Rs.2000.00\nFrom HDFC Bank A/C *6789\nTo CRED Club\nOn 28/06/26\nRef 512345678916\nNot You?", "hdfc-upi-sent-v1", "bank"],
];

describe("cardSignal on bank messages, read by the app's own rules", () => {
  it.each(SAMPLES)("%s: %s", async (sender, body, rule, side) => {
    const id = `m${++mockSeq}`;
    await processBatch([{ id, source: "sms-on-open", sender, body, receivedAt: mockSeq }]);
    const row = raw
      .prepare("SELECT matched_rule, parsed_json FROM raw_messages WHERE id = ?")
      .get(id) as { matched_rule: string; parsed_json: string };
    expect([row.matched_rule, JSON.parse(row.parsed_json).card]).toEqual([rule, side]);
  });
});

describe("cardSignal on other readers", () => {
  const bill = "Rs.2,000 debited from A/c XX1234 towards Credit Card payment";

  it("trusts a built-in bank rule over the words credit card", () => {
    expect(cardSignal("hdfc-upi-sent-v1", bill)).toBe("bank");
  });

  // The generic fallback, a user's own rule, and no rule at all.
  const LOOSE = ["upi-generic-v1", "id42", null];

  it.each(LOOSE)("knows money leaving a bank account to pay a card's bill (%s)", (rule) => {
    expect(cardSignal(rule, bill)).toBe("bank");
    expect(cardSignal(rule, "A/c XX1234 debited by Rs.2,000 for Credit Card bill")).toBe("bank");
    expect(cardSignal(rule, "Rs.2,000 paid from your HDFC Bank Account 1234 to ICICI Credit Card 7777")).toBe("bank");
    expect(cardSignal(rule, "Rs.2,000 debited from A/c XX1234")).toBe("bank");
  });

  it.each(LOOSE)("asks about a card purchase it can't place (%s)", (rule) => {
    expect(cardSignal(rule, "Rs.900 spent on your HDFC Bank Card x4321 at SWIGGY on 07-02-2026.")).toBe("unsure");
    expect(cardSignal(rule, "Rs.900 debited from your Credit Card A/c XX4321 at SWIGGY")).toBe("unsure");
    expect(cardSignal(rule, "Rs.900 debited from your Credit Card's Account XX4321")).toBe("unsure");
    for (const card of ["Card XX4321", "Card ending 4321", "Card no. 4321", "Card (XX4321)"]) {
      expect(cardSignal(rule, `Your Credit ${card} account debited by Rs.900`)).toBe("unsure");
    }
    expect(cardSignal(rule, "Payment of Rs.900 received on your Credit Card XX4321")).toBe("unsure");
  });

  it.each(LOOSE)("doesn't ask about debit cards, or the word card on its own (%s)", (rule) => {
    expect(cardSignal(rule, "Rs.900 spent on your HDFC Bank Debit Card x4321 at SWIGGY")).toBe("bank");
    expect(cardSignal(rule, "Rs.900 sent to CARD WORLD on 07-02-2026")).toBe("bank");
  });

  it("reads ICICI AutoPay as a card's only when the card is what paid", () => {
    const autopay = (from: string, to: string) =>
      cardSignal("icici-autopay-debit-v1", `Rs.649.00 debited from ${from} towards AutoPay for ${to}.`);
    expect(autopay("ICICI Bank Credit Card XX7777", "Netflix subscription")).toBe("card");
    expect(autopay("ICICI Bank Account XX123", "Netflix subscription")).toBe("bank");
    expect(autopay("ICICI Bank Account XX123", "Credit Card bill")).toBe("bank");
    expect(autopay("ICICI Bank Acct XX123 to Credit Card XX7777", "bill")).toBe("bank");
    expect(autopay("ICICI Bank Debit Card XX123", "Netflix subscription")).toBe("bank");
    expect(autopay("ICICI Bank Card XX7777", "Netflix subscription")).toBe("unsure");
  });
});

describe("resolveOnCard", () => {
  it("puts everything on a Credit Card account on the card side", () => {
    expect(resolveOnCard("bank", "CREDIT_CARD")).toBe(true);
    expect(resolveOnCard("unsure", "CREDIT_CARD")).toBe(true);
  });

  it("lets a set type answer for an unsure message, and otherwise asks", () => {
    expect(resolveOnCard("unsure", "SAVINGS")).toBe(false);
    expect(resolveOnCard("unsure", "OTHER")).toBe(false);
    expect(resolveOnCard("unsure", null)).toBeNull();
  });

  it("follows a message that says", () => {
    expect(resolveOnCard("card", null)).toBe(true);
    expect(resolveOnCard("bank", null)).toBe(false);
  });
});

describe("isCardBillPayee", () => {
  it.each(["CRED", "CRED Club", "HDFC Credit Card", "Card bill", "CC payment"])("accepts %s", (p) =>
    expect(isCardBillPayee(p)).toBe(true)
  );
  it.each(["CREDENCE FOODS", "SACRED BOOKS", "Swiggy", "", null])("rejects %s", (p) =>
    expect(isCardBillPayee(p)).toBe(false)
  );
  it("knows CRED's UPI IDs", () => {
    expect(isCardBillPayee(null, "cred.club@axisb")).toBe(true);
    expect(isCardBillPayee(null, "credence@okaxis")).toBe(false);
  });
});
