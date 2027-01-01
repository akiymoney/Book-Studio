const TAG = /<!--[\s\S]*?-->|<(script|style)\b[\s\S]*?<\/\1\s*>|<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b[^<>]*>|</gi;
const KEEP = new Set(["b", "i", "u", "em", "strong", "h2", "p", "br", "div"]);

export function clean(html) {
  return String(html ?? "").replace(TAG, (m, bad, slash, tag) => {
    if (!tag) return m === "<" ? "&lt;" : "";
    tag = tag.toLowerCase();
    return KEEP.has(tag) ? `<${slash}${tag}>` : "";
  });
}
