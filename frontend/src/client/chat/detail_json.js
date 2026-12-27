// Only embed self-contained raster files. Never load a URL from a tool result.
export function rasterDataUrl(value) {
  if (typeof value !== "string" || value.length < 12) return null;
  const text = value.trim();
  const header = /^data:image\/(png|jpe?g|webp|gif);base64,/i.exec(text);
  const data = text.slice(header?.[0].length || 0).replace(/\s/g, "");
  let type;
  if (data.startsWith("iVBORw0KGgo")) type = "png";
  else if (data.startsWith("/9j/")) type = "jpeg";
  else if (/^R0lGOD[ld]h/.test(data)) type = "gif";
  else if (data.startsWith("UklGR") && data.length >= 16) {
    try {
      if (atob(data.slice(0, 16)).slice(8) === "WEBP") type = "webp";
    } catch { return null; }
  }
  if (!type || (header && header[1].toLowerCase().replace("jpg", "jpeg") !== type)) return null;
  if (data.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return null;
  return `data:image/${type};base64,${data}`;
}
