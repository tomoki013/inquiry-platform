/** Project-owned addresses must stay out of external delivery, except the
 * exact support mailbox on Cc when sending from that mailbox itself.
 * Inbound support copies are already treated as system mail; other operator
 * identities may instead be journaled, so they must not use this exception. */
export function outboundRecipientsAllowed(input: {
  from: string;
  supportEmail?: string;
  to: string[];
  cc: string[];
  bcc: string[];
  ownAddresses: string[];
  ownDomains: string[];
}): boolean {
  const normalize = (address: string) => address.trim().toLowerCase();
  const addresses = new Set(input.ownAddresses.map(normalize));
  const domains = new Set(input.ownDomains.map(normalize));
  const support = normalize(input.supportEmail ?? "");
  const own = (address: string) =>
    address === support ||
    addresses.has(address) ||
    domains.has(address.split("@")[1] ?? "");
  const allowed = (value: string, cc: boolean) => {
    const address = normalize(value);
    if (/^import-[a-f0-9]{32,64}@/.test(address)) return false;
    if (cc && support && address === support && normalize(input.from) === support) return true;
    return !own(address);
  };
  return (
    input.to.every((address) => allowed(address, false)) &&
    input.cc.every((address) => allowed(address, true)) &&
    input.bcc.every((address) => allowed(address, false))
  );
}
