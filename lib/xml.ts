// The XML a prompt's data comes in: one tag per entry, details only in attributes our code writes,
// and every character of someone else's text escaped, so no text can close a tag or open a new one.

/** Text as element content: `&`, `<` and `>` escaped. */
export const escapeText = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** Text as an attribute value: the same, and `"` too. */
export const escapeAttr = (text: string): string => escapeText(text).replaceAll('"', "&quot;");

/** The attributes of a tag, in order; one that is undefined is left out. */
export type Attrs = Record<string, string | number | boolean | undefined>;

const attrs = (values: Attrs): string =>
  Object.entries(values)
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => ` ${name}="${escapeAttr(String(value))}"`)
    .join("");

/** `<name a="b">`, its `content` (already escaped) on lines of its own, and `</name>`; self-closing without content. */
export function element(name: string, values: Attrs, content?: string): string {
  return content === undefined
    ? `<${name}${attrs(values)}/>`
    : `<${name}${attrs(values)}>\n${content}\n</${name}>`;
}

/** `<name>text</name>` on one line, the text escaped. */
export const inline = (name: string, text: string): string => `<${name}>${escapeText(text)}</${name}>`;
