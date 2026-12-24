const INVALID_FILENAME_CHARS = /[<>:"/\\|?*\p{Cc}]+/gu;
const WEBHOOK_URL_TOKEN =
  /(\/(?:v1\\*\/hooks\\*\/[0-9a-f]{16}|api\\*\/hooks)\\*\/[^/\s"'\\]+\\*\/)(?:[A-Za-z0-9_-]|%[\da-fA-F]{2})+/g;

export function sanitizeDownloadBaseName(value: string, fallback = "message"): string {
  const cleaned = value
    .replace(WEBHOOK_URL_TOKEN, "$1[withheld]")
    .trim()
    .replace(INVALID_FILENAME_CHARS, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  const sliced = Array.from(cleaned).slice(0, 80).join("");
  return sliced.length > 0 ? sliced : fallback;
}

export function downloadTextFile(
  content: string,
  fileName: string,
  mimeType = "text/markdown; charset=utf-8",
): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = fileName;
    anchor.style.display = "none";
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
