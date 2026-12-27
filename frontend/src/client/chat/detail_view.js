import { highlightCodeInto } from "./markdown.js";
import { copyText, t } from "../core/dom.js";
import { rasterDataUrl } from "./detail_json.js";

// Derive the presentation without mutating the persisted task or copy payload.
function previewJson(payload, images) {
  return JSON.stringify(payload, (key, value) => {
    if (typeof value !== "string") return value;
    const src = rasterDataUrl(value);
    if (src) {
      if (!images.has(src)) images.set(src, images.size + 1);
      return `[${t("Tool output image")} #${images.get(src)}]`;
    }
    // Pilot serializes leaf output as a JSON string. Expand structured values
    // only in the preview, including nested responses from tool wrappers.
    if (/^\s*(?:\{|\[)/.test(value)) {
      try { return JSON.parse(value); } catch { /* Ordinary text. */ }
    }
    return value;
  }, 2);
}

export function clearDetail(pre) {
  if (pre.previousElementSibling?.classList.contains("detail-tools")) pre.previousElementSibling.remove();
  if (pre.previousElementSibling?.classList.contains("detail-images")) pre.previousElementSibling.remove();
  pre.parentElement.scrollTop = 0;
}

export function renderDetailJson(pre, payload) {
  clearDetail(pre);
  const images = new Map();
  const text = previewJson(payload, images);
  // Bound the token DOM for long numeric arrays. Keep the full tail selectable.
  const end = text.length > 64000 ? text.lastIndexOf("\n", 64000) : text.length;
  pre.replaceChildren();
  highlightCodeInto(pre, text.slice(0, end), "json");
  if (end < text.length) pre.append(text.slice(end));
  if (images.size) {
    const gallery = document.createElement("div");
    gallery.className = "detail-images";
    for (const [src, index] of images) {
      const figure = document.createElement("figure");
      figure.className = "detail-image";
      const img = document.createElement("img");
      const caption = document.createElement("figcaption");
      const format = src.slice(11, src.indexOf(";")).toUpperCase();
      img.alt = `${t("Tool output image")} #${index}`;
      img.addEventListener("load", () => {
        caption.textContent = `#${index} · ${format} · ${img.naturalWidth}×${img.naturalHeight}`;
      });
      img.addEventListener("error", () => {
        img.hidden = true;
        caption.textContent = `${img.alt} · ${t("Unavailable")}`;
      });
      img.src = src;
      figure.append(img, caption);
      gallery.append(figure);
    }
    pre.before(gallery);
  }
  const tools = document.createElement("div");
  tools.className = "detail-tools";
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = t("Copy") + " JSON";
  button.addEventListener("click", async () => {
    try {
      await copyText(JSON.stringify(payload, null, 2));
      button.textContent = t("Copied");
    } catch {
      button.textContent = t("Error");
    }
    setTimeout(() => { button.textContent = t("Copy") + " JSON"; }, 1800);
  });
  tools.append("JSON", button);
  pre.before(tools);
}
