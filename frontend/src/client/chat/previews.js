// SPDX-License-Identifier: MulanPSL-2.0
import { rasterDataUrl } from "./detail_json.js";
import { t } from "../core/dom.js";

// Capability results may be a raw image, a camera envelope or nested MCP content.
// Ignore remote URLs, non-image binary data, and repeated copies in the same result.
export function resultImages(output) {
  const images = new Set();
  const visit = (value, depth) => {
    if (!value || depth > 16 || images.size >= 12) return;
    if (typeof value === "string") {
      const text = value.trim();
      if (/^[{["]/.test(text)) {
        try { visit(JSON.parse(text), depth + 1); return; } catch { /* plain text */ }
      }
      const src = rasterDataUrl(text);
      if (src) images.add(src);
      else for (const m of text.matchAll(/data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/]+=*/gi)) {
        const url = rasterDataUrl(m[0]);
        if (url) images.add(url);
        if (images.size >= 12) break;
      }
    } else if (typeof value === "object") {
      for (const child of Object.values(value)) {
        if (images.size >= 12) break;
        visit(child, depth + 1);
      }
    }
  };
  visit(output, 0);
  return [...images];
}

export function previewButton(img) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "chat-preview";
  button.setAttribute("aria-haspopup", "dialog");
  button.setAttribute("aria-label", img.alt || t("Preview image"));
  button.append(img);
  button.addEventListener("click", () => {
    if (!img.naturalWidth) return;
    const dialog = document.createElement("dialog");
    dialog.className = "chat-image-dialog";
    dialog.setAttribute("aria-label", button.getAttribute("aria-label"));
    const full = new Image();
    full.src = img.src;
    full.alt = img.alt;
    const close = document.createElement("button");
    close.type = "button";
    close.textContent = "×";
    close.setAttribute("aria-label", t("Close"));
    close.onclick = () => dialog.close();
    dialog.onclick = (e) => { if (e.target === dialog) dialog.close(); };
    dialog.onclose = () => dialog.remove();
    dialog.append(full, close);
    document.body.append(dialog);
    dialog.showModal();
  });
  return button;
}
