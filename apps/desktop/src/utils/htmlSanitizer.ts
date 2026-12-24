const FORBIDDEN_TAGS = new Set([
  "SCRIPT",
  "STYLE",
  "IFRAME",
  "OBJECT",
  "EMBED",
  "FORM",
  "INPUT",
  "BUTTON",
  "TEXTAREA",
  "SELECT",
  "LINK",
  "META",
  "BASE",
]);

const ALLOWED_URL_PROTOCOLS = /^(https?:|mailto:|tel:|\/|#)/i;

/**
 * Strips executable markup, inline event handlers, and unsafe protocols from rich HTML
 * before injecting into contentEditable editors (RULES.md Rule 23).
 */
export function sanitizeRichHtml(rawHtml: string): string {
  if (!rawHtml) return "";
  if (typeof DOMParser === "undefined") {
    return rawHtml.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
  }
  const parser = new DOMParser();
  const doc = parser.parseFromString(rawHtml, "text/html");

  const walk = (node: Node): void => {
    const children = Array.from(node.childNodes);
    for (const child of children) {
      if (child.nodeType === Node.ELEMENT_NODE) {
        const el = child as HTMLElement;
        if (FORBIDDEN_TAGS.has(el.tagName)) {
          el.remove();
          continue;
        }
        const attrs = Array.from(el.attributes);
        for (const attr of attrs) {
          const name = attr.name.toLowerCase();
          const val = attr.value.trim();
          if (name.startsWith("on") || name === "srcdoc" || name === "formaction") {
            el.removeAttribute(attr.name);
            continue;
          }
          if ((name === "href" || name === "src" || name === "xlink:href") && val && !ALLOWED_URL_PROTOCOLS.test(val)) {
            el.removeAttribute(attr.name);
          }
        }
        walk(el);
      }
    }
  };

  walk(doc.body);
  return doc.body.innerHTML;
}
