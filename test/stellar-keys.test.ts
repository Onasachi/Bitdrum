import { describe, expect, it } from "vitest";
import { deriveStellarKey, isStellarAccount, stellarKeypair, wipeStellarKey } from "../src/stellar/keys.js";

describe("Stellar keys", () => {
  // SEP-0005's published test vectors: the same words open these accounts in any Stellar wallet.
  it("derives SEP-0005's first account from a 12-word phrase", () => {
    const k = deriveStellarKey("illness spike retreat truth genius clock brain pass fit cave bargain toe");
    expect(k.address).toBe("GDRXE2BQUC3AZNPVFSCEZ76NJ3WWL25FYFK6RGZGIEKWE4SOOHSUJUJ6");
    expect(stellarKeypair(k).secret()).toBe("SBGWSG6BTNCKCOB3DIFBGCVMUPQFYPA2G4O34RMTB343OYPXU5DJDVMN");
  });

  it("refuses a phrase that isn't one", () => {
    expect(() => deriveStellarKey("not a real phrase at all")).toThrow(/valid recovery phrase/);
  });

  it("wipes the secret", () => {
    const k = deriveStellarKey("illness spike retreat truth genius clock brain pass fit cave bargain toe");
    wipeStellarKey(k);
    expect(k.secret.every((b) => b === 0)).toBe(true);
  });

  it("checks addresses with their checksum", () => {
    expect(isStellarAccount("GDRXE2BQUC3AZNPVFSCEZ76NJ3WWL25FYFK6RGZGIEKWE4SOOHSUJUJ6")).toBe(true);
    expect(isStellarAccount("GDRXE2BQUC3AZNPVFSCEZ76NJ3WWL25FYFK6RGZGIEKWE4SOOHSUJUJ7")).toBe(false);
    expect(isStellarAccount("CBWY75BGXII7KOCWWRHKCJ5LXOZZGKIBS6SVYJODYOIMWQ5WPRFR3GGV")).toBe(false);
  });
});
