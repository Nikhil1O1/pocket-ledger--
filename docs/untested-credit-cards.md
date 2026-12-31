# Credit cards: checks that still need a phone

2026-12-30, branch `credit-cards` (PR #1), including the review fixes after `666acde7`.

How to use: change `[ ]` to `[x]` only after seeing it work on a real phone. Fill in **Result** with the date, who checked, what was seen and what was not. If it fails, leave it unticked and write `FAILED` and the error. Never delete an item.

Blocked by: no phone or emulator was connected to the Mac.

## Needs an Android phone

- [ ] **Update over the installed app.** Back up in Settings, then install the new APK over the old app. Expected: it installs as an update and keeps all data (`src/db/migrations.ts`, `src/db/cardBackfill.ts`, database v8 to v9).
  **Result:**
- [ ] **Past data.** Expected: old card purchases are in Cards, bank entries stay in Home and Ledger, and no bank account became a credit card.
  **Result:**
- [ ] **Five-tab bar**, also with large system text. Expected: no clipped labels.
  **Result:**
- [ ] **Review.** Expected: "Credit card" or "Bank account" with the last 4 digits; the large amount is not cut off (it looked cut off in a desktop browser) (`src/features/review/ReviewCard.tsx`). Also open a card and answer at once: the answer must stay. That late-lookup fix has no automated test.
  **Result:**
- [ ] **Edit.** Expected: the label shows under Account; an account with no type shows the "On a credit card" switch (`src/app/transaction/[id].tsx`).
  **Result:**
- [ ] **A real card SMS and a real bill payment.** Expected: the purchase is in Cards only; the bill payment counts once on Home.
  **Result:**

- [ ] **Running balances.** Expected: the update adds them without losing data (`src/db/migrations.ts`, database v10). In Ledger, long-press a real payment, choose "Add to a running balance" and pick a person. The next payment to them joins by itself. The first payment back from them may need adding once, because banks often name the sender differently.
  **Result:**

## Seen in a desktop browser with sample data

- [x] Review labels, Edit label, and the "Overpaid" balance on Cards.
  **Result:** 2026-12-30, Claude, headless Chrome with the web build. Small fixes made afterwards were covered by tests only.

## Deliberately not done

- A friend's split payback settled before the account has a type is not counted.
- A date-only card message that arrives the next day can be left out of "what I owe" if the balance was set the day before.
- A gateway entry is not sent back to Review if approval is turned on between the two messages. It moves when the account is given a type.
- Three tests failed before this work and still fail: AU Bank ATM withdrawal, and two IDBI credit messages.

## Found while verifying

