import type { ParsedAttachment } from "@inquiry-platform/mail-parser";

export function attachmentAllowed(attachment: ParsedAttachment): boolean {
  const { filename, contentType, bytes } = attachment;
  if (!bytes.length || bytes.length > 3 * 1024 * 1024 || /\p{Cc}/u.test(filename ?? ""))
    return false;
  const extension = filename?.split(".").pop()?.toLowerCase();
  const begins = (...signature: number[]) =>
    signature.every((value, index) => bytes[index] === value);
  switch (contentType) {
    case "application/pdf":
      return extension === "pdf" && begins(37, 80, 68, 70, 45);
    case "image/png":
      return extension === "png" && begins(137, 80, 78, 71, 13, 10, 26, 10);
    case "image/jpeg":
      return (extension === "jpg" || extension === "jpeg") && begins(255, 216, 255);
    case "text/plain": {
      if (extension !== "txt") return false;
      try {
        const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
        return !/\p{Cc}/u.test(text.replace(/[\n\r\t]/g, ""));
      } catch {
        return false;
      }
    }
    default:
      return false;
  }
}
