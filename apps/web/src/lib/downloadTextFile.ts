const INVALID_FILENAME_CHARS = /[<>:"/\\|?*\p{Cc}]+/gu;

export function sanitizeDownloadBaseName(value: string, fallback = "message"): string {
  const cleaned = value
    .trim()
    .replace(INVALID_FILENAME_CHARS, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 80);
  return cleaned.length > 0 ? cleaned : fallback;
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
