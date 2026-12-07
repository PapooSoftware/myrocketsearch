// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The loader's magnifier, in one place.
 *
 * It hangs in the header on the magnifier icon (ticket K-020) and in the
 * administration menu on the "MyRocketSearch" entry (ticket K-019). Two copies
 * of the same drawing would drift apart at the next change of shape.
 *
 * `currentColor` and `1em` are deliberate: the drawing inherits colour and size
 * of the place where it hangs, and thus goes along with a theme change as well.
 */
export function searchGlyph(doc: Document): SVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = doc.createElementNS(ns, "svg") as SVGElement;
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "1em");
  svg.setAttribute("height", "1em");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const path = doc.createElementNS(ns, "path");
  path.setAttribute("d", "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4.2-4.2");
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "1.9");
  path.setAttribute("stroke-linecap", "round");
  path.setAttribute("stroke-linejoin", "round");
  svg.appendChild(path);
  return svg;
}
