// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Hand a generated file to the browser (K-048).
 *
 * A link with `download` is the only way that manages without a clipboard
 * and works in the frame: the service has already sent the content,
 * here only the file is made from it.
 *
 * The object address is released again at once. The click has already taken over
 * the content at that point; without the release it would stay in memory until
 * the page is reloaded.
 */
export function saveFile(filename: string, bytes: ArrayBuffer, type: string): void {
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
