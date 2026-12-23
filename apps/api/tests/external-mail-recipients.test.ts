import { describe, expect, it } from "vitest";
import { outboundRecipientsAllowed } from "../src/domain/external-mail-recipients";

const base = {
  from: "contact@example.com",
  supportEmail: "contact@example.com",
  to: ["partner@external.example"],
  cc: [] as string[],
  bcc: [] as string[],
  ownAddresses: ["contact@example.com", "noreply@example.com", "help@another.example"],
  ownDomains: ["example.com", "another.example"],
};

describe("outbound support mailbox copy", () => {
  it("allows a support sender to copy its own exact support address", () => {
    expect(outboundRecipientsAllowed({ ...base, cc: ["Contact@Example.com"] })).toBe(true);
  });

  it("keeps ordinary external recipients allowed", () => {
    expect(outboundRecipientsAllowed(base)).toBe(true);
    expect(outboundRecipientsAllowed({ ...base, cc: ["other@external.example"] })).toBe(true);
  });

  it("rejects the support address in To or Bcc even when also present in Cc", () => {
    const cc = ["contact@example.com"];
    expect(outboundRecipientsAllowed({ ...base, cc, to: cc })).toBe(false);
    expect(outboundRecipientsAllowed({ ...base, cc, bcc: cc })).toBe(false);
  });

  it("does not allow another sender to copy the support mailbox", () => {
    expect(
      outboundRecipientsAllowed({
        ...base,
        from: "operator@example.com",
        cc: ["contact@example.com"],
      }),
    ).toBe(false);
  });

  it("rejects other system and Project recipients in every address field", () => {
    for (const field of ["to", "cc", "bcc"]) {
      for (const address of [
        "noreply@example.com",
        "help@another.example",
        "any@another.example",
        `import-${"a".repeat(32)}@external.example`,
      ]) {
        expect(outboundRecipientsAllowed({ ...base, [field]: [address] })).toBe(false);
      }
    }
  });

  it("never permits an import address even when misconfigured as support", () => {
    const address = `import-${"a".repeat(32)}@example.com`;
    expect(
      outboundRecipientsAllowed({
        ...base,
        from: address,
        supportEmail: address,
        cc: [address],
      }),
    ).toBe(false);
  });
});
