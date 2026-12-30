/// <reference types="jest" />
import { asksForSide, sideForAccount, sideLabel } from "@/lib/account";

describe("the side of an entry being edited", () => {
  it("follows an account whose type is set", () => {
    expect(sideForAccount({ type: "CREDIT_CARD" }, false)).toBe(true);
    expect(sideForAccount({ type: "SAVINGS" }, true)).toBe(false);
  });

  it("stays as it was with no account, or one with no type, and can still be changed", () => {
    for (const account of [null, { type: null }]) {
      expect(sideForAccount(account, true)).toBe(true);
      expect(sideForAccount(account, false)).toBe(false);
      expect(asksForSide(account)).toBe(true);
    }
    expect(asksForSide({ type: "SAVINGS" })).toBe(false);
  });

  it("is named in words", () => {
    expect([sideLabel(true), sideLabel(false)]).toEqual(["Credit card", "Bank account"]);
  });
});
