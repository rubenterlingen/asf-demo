// What the ASF tool set does to the text of a write before it goes out: the mentions, and the
// sections of a body it may change. Local string work, no call.

/** Code, where a mention notifies no one and an `@` is code's own: a fence or an inline span. */
const CODE = /(```[\s\S]*?(?:```|$)|`[^`\n]*`)/;

/** An `@` that starts a mention: not inside a word, as in an email address. */
const MENTION = /(^|[^\w@`])@(?=[A-Za-z0-9])/g;

/**
 * `text` with the `@` taken off each mention of someone not in `people`: the people in the
 * subject's conversation, as its tracker names them (a GitHub login, a Jira display name, which
 * may hold spaces). A mention in code stays as it is.
 */
export function keepMentions(text: string, people: ReadonlySet<string>): string {
  const names = [...people].map((name) => name.toLowerCase());
  return text
    .split(CODE)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part.replace(MENTION, (match, before: string, offset: number) => {
            const rest = part.slice(offset + match.length).toLowerCase();
            const known = names.some(
              (name) => rest.startsWith(name) && !/[\w-]/.test(rest.charAt(name.length)),
            );
            return known ? match : before;
          }),
    )
    .join("");
}

/** A level-two heading's line, as `## Plan`. */
const heading = (name: string) => new RegExp(`^##\\s+${name}\\s*$`, "i");

/**
 * `body` with its `## <name>` section replaced by `content`, or added at the end when it has none:
 * everything outside the section stays as it is. The section runs to the next heading of level one
 * or two.
 */
export function withSection(body: string, name: string, content: (old: string) => string): string {
  const lines = body.split("\n");
  const start = lines.findIndex((line) => heading(name).test(line));
  if (start === -1) return `${body.trimEnd()}\n\n## ${name}\n\n${content("").trim()}`.trimStart();
  const after = lines.slice(start + 1).findIndex((line) => /^#{1,2}\s/.test(line));
  const end = after === -1 ? lines.length : start + 1 + after;
  const old = lines
    .slice(start + 1, end)
    .join("\n")
    .trim();
  const rest = lines.slice(end);
  return [
    ...lines.slice(0, start),
    `## ${name}`,
    "",
    content(old).trim(),
    ...(rest.length ? ["", ...rest] : []),
  ].join("\n");
}
