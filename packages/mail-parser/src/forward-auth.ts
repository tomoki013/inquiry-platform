import { addressParser } from "postal-mime";

const HEADER_LIMIT = 64 * 1024;

type ForwardAuth = {
  decision: "authenticated" | "quarantine" | "not_allowed";
  reason?:
    | "no_authentication_results"
    | "untrusted_authserv"
    | "invalid_dmarc"
    | "wrong_from_domain";
  from?: string;
  dmarc?: "pass" | "fail" | "none" | "unavailable";
  spfPass?: boolean;
  dkimPass?: boolean;
};

/** Read the outer RFC 5322 header block, preserving field order and duplicates. */
function outerHeaders(raw: Uint8Array): Array<{ name: string; value: string }> {
  const text = new TextDecoder().decode(raw.subarray(0, HEADER_LIMIT));
  const end = /\r?\n\r?\n/.exec(text)?.index;
  if (end === undefined) return [];
  const lines = text
    .slice(0, end)
    .replace(/\r?\n(?=[ \t])/g, " ")
    .split(/\r?\n/);
  const headers = [];
  for (const line of lines) {
    const field = /^([!-9;-~]+):[ \t]*(.*)$/.exec(line);
    if (!field?.[1] || field[2] === undefined) return [];
    headers.push({ name: field[1].toLowerCase(), value: field[2] });
  }
  return headers;
}

/** Remove RFC comment text before reading the verifier's structured result. */
function removeComments(value: string): string | undefined {
  let depth = 0;
  let text = "";
  for (let i = 0; i < value.length; i++) {
    const character = value[i];
    if (character === "\\" && depth) {
      i++;
    } else if (character === "(") {
      if (depth++ === 0) text += " ";
      if (depth > 16) return;
    } else if (character === ")") {
      if (!depth--) return;
    } else if (depth === 0) {
      if (character === '"' || character === "\\") return;
      text += character;
    }
  }
  return depth === 0 ? text : undefined;
}

/** Only call on SMTP mail received with Cloudflare acting as the domain's MX. */
export function verifyForwardedSender(raw: Uint8Array, allowedAddress: string): ForwardAuth {
  const headers = outerHeaders(raw);
  const senders = headers.filter((field) => field.name === "from");
  const accounts = addressParser(senders[0]?.value ?? "");
  const from = accounts[0]?.address;
  if (
    senders.length !== 1 ||
    accounts.length !== 1 ||
    !from ||
    from.toLowerCase() !== allowedAddress.toLowerCase()
  ) {
    return { decision: "not_allowed" };
  }

  const first = headers.find((field) => field.name === "authentication-results");
  if (!first) {
    return {
      decision: "quarantine",
      from,
      dmarc: "unavailable",
      reason: "no_authentication_results",
    };
  }
  const results = removeComments(first.value);
  const [service, ...methods] = results?.split(";") ?? [];
  if (!/^mx\.cloudflare\.net(?:[ \t]+1)?$/i.test(service?.trim() ?? "")) {
    return { decision: "quarantine", from, dmarc: "unavailable", reason: "untrusted_authserv" };
  }

  const dmResults = methods.filter((method) => /^\s*dmarc\b/i.test(method));
  const dmarc = /^\s*dmarc(?:\/1)?\s*=\s*(pass|fail|none)(?=\s|$)(.*)$/i.exec(dmResults[0] ?? "");
  if (dmResults.length !== 1 || !dmarc) {
    return { decision: "quarantine", from, dmarc: "unavailable", reason: "invalid_dmarc" };
  }
  const domain = from.slice(from.lastIndexOf("@") + 1).toLowerCase();
  const properties = [...(dmarc[2] ?? "").matchAll(/(?:^|\s)header\.from\s*=\s*([^\s]+)/gi)];
  if (
    properties.length > 1 ||
    (properties.length === 1 && properties[0]?.[1]?.toLowerCase() !== domain)
  ) {
    return { decision: "quarantine", from, dmarc: "unavailable", reason: "wrong_from_domain" };
  }
  const status = dmarc[1]?.toLowerCase() as "pass" | "fail" | "none";
  return {
    from,
    decision: status === "pass" ? "authenticated" : "quarantine",
    dmarc: status,
    spfPass: methods.some((method) => /^\s*spf(?:\/1)?\s*=\s*pass(?:\s|$)/i.test(method)),
    dkimPass: methods.some((method) => /^\s*dkim(?:\/1)?\s*=\s*pass(?:\s|$)/i.test(method)),
  };
}
