// Jira's rich text, the Atlassian Document Format (ADF), and Markdown, both ways: Begin shows a
// Jira ticket's body and comments to the agent as Markdown, and End turns the agent's Markdown into
// ADF to post. It covers what tickets use: paragraphs, headings, lists, code, quotes, rules, links,
// mentions and emphasis. A node it doesn't know becomes its text.

/** An ADF node: a block, an inline node, or the document itself. */
export type AdfNode = {
  type: string;
  attrs?: Record<string, unknown>;
  content?: AdfNode[];
  text?: string;
  marks?: AdfMark[];
};

export type AdfMark = { type: string; attrs?: Record<string, unknown> };

export type AdfDoc = AdfNode & { type: "doc"; version: 1; content: AdfNode[] };

// ADF → Markdown

/** A document, or any node, as Markdown; a mention as `@Display Name`. */
export function adfToMarkdown(doc: AdfNode | null | undefined): string {
  if (!doc) return "";
  return blocks(doc.content ?? [doc]).trim();
}

/** An attribute that should be text; anything else counts as none. */
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

const blocks = (nodes: AdfNode[]): string => nodes.map(block).filter(Boolean).join("\n\n");

const INLINE = new Set(["text", "mention", "hardBreak", "emoji", "inlineCard", "date", "status"]);

function block(node: AdfNode): string {
  const children = node.content ?? [];
  switch (node.type) {
    case "paragraph":
      return inline(children);
    case "heading": {
      const level = Math.min(6, Math.max(1, Number(node.attrs?.level) || 1));
      return `${"#".repeat(level)} ${inline(children)}`;
    }
    case "bulletList":
      return children.map((item) => listItem("- ", item)).join("\n");
    case "orderedList": {
      const start = Number(node.attrs?.order) || 1;
      return children.map((item, i) => listItem(`${String(start + i)}. `, item)).join("\n");
    }
    case "codeBlock": {
      const language = typeof node.attrs?.language === "string" ? node.attrs.language : "";
      return `\`\`\`${language}\n${plain(children)}\n\`\`\``;
    }
    case "blockquote":
      return prefixLines(blocks(children), "> ");
    case "rule":
      return "---";
    default:
      // A block it doesn't know, as a panel or a table: its content, or its text.
      if (INLINE.has(node.type)) return inline([node]);
      return children.some((child) => INLINE.has(child.type)) ? inline(children) : blocks(children);
  }
}

/** A list item: its marker, and its blocks, indented under it. */
function listItem(marker: string, item: AdfNode): string {
  const text = blocks(item.content ?? []);
  const indent = " ".repeat(marker.length);
  const [first = "", ...rest] = text.split("\n");
  return [marker + first, ...rest.map((line) => (line ? indent + line : line))].join("\n");
}

const prefixLines = (text: string, prefix: string): string =>
  text
    .split("\n")
    .map((line) => (line ? prefix + line : prefix.trimEnd()))
    .join("\n");

/** The text of nodes, with no Markdown: a code block's. */
const plain = (nodes: AdfNode[]): string =>
  nodes.map((node) => (node.type === "hardBreak" ? "\n" : (node.text ?? plain(node.content ?? [])))).join("");

/** Inline nodes; neighbours under one link share it, as `[linked **strong**](url)`. */
function inline(nodes: AdfNode[]): string {
  const href = (node: AdfNode | undefined) =>
    str(node?.marks?.find((mark) => mark.type === "link")?.attrs?.href);
  let out = "";
  for (let i = 0; i < nodes.length;) {
    const link = href(nodes[i]);
    let end = i + 1;
    while (link !== undefined && end < nodes.length && href(nodes[end]) === link) end++;
    const run = nodes.slice(i, end);
    out +=
      link === undefined
        ? run.map(inlineNode).join("")
        : `[${run.map((node) => inlineNode({ ...node, marks: (node.marks ?? []).filter((m) => m.type !== "link") })).join("")}](${link})`;
    i = end;
  }
  return out;
}

function inlineNode(node: AdfNode): string {
  switch (node.type) {
    case "text":
      return marked(node.text ?? "", node.marks ?? []);
    case "hardBreak":
      return "\n";
    case "mention": {
      const name = str(node.attrs?.text) ?? str(node.attrs?.id) ?? "";
      return name.startsWith("@") ? name : `@${name}`;
    }
    case "emoji":
      return str(node.attrs?.text) ?? str(node.attrs?.shortName) ?? "";
    case "inlineCard":
      return str(node.attrs?.url) ?? "";
    default:
      return node.text ?? inline(node.content ?? []);
  }
}

/** Text with its marks but its link, which `inline` adds: code innermost. */
function marked(text: string, marks: AdfMark[]): string {
  const has = (type: string) => marks.find((mark) => mark.type === type);
  let out = has("code") ? `\`${text}\`` : text;
  if (has("em")) out = `*${out}*`;
  if (has("strong")) out = `**${out}**`;
  if (has("strike")) out = `~~${out}~~`;
  return out;
}

// Markdown → ADF

/** Markdown, as the agent writes it, as an ADF document. */
export function markdownToAdf(markdown: string): AdfDoc {
  return { type: "doc", version: 1, content: parseBlocks(markdown.replace(/\r\n?/g, "\n").split("\n")) };
}

const FENCE = /^\s*```\s*([\w+#.-]*)\s*$/;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const QUOTE = /^\s*>\s?(.*)$/;
const ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;

const indentOf = (line: string): number => /^\s*/.exec(line)?.[0].length ?? 0;

function parseBlocks(lines: string[]): AdfNode[] {
  const nodes: AdfNode[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const code: string[] = [];
      for (i++; i < lines.length && !/^\s*```\s*$/.test(lines[i] ?? ""); i++) code.push(lines[i] ?? "");
      i++;
      nodes.push({
        type: "codeBlock",
        ...(fence[1] ? { attrs: { language: fence[1] } } : {}),
        content: code.length ? [{ type: "text", text: code.join("\n") }] : [],
      });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      nodes.push({
        type: "heading",
        attrs: { level: heading[1]?.length ?? 1 },
        content: parseInline(heading[2] ?? ""),
      });
      i++;
      continue;
    }
    if (RULE.test(line)) {
      nodes.push({ type: "rule" });
      i++;
      continue;
    }
    if (QUOTE.test(line)) {
      const quoted: string[] = [];
      for (; i < lines.length && QUOTE.test(lines[i] ?? ""); i++)
        quoted.push(QUOTE.exec(lines[i] ?? "")?.[1] ?? "");
      nodes.push({ type: "blockquote", content: parseBlocks(quoted) });
      continue;
    }
    const item = ITEM.exec(line);
    if (item) {
      const list = parseList(lines, i);
      nodes.push(list.node);
      i = list.next;
      continue;
    }
    const paragraph: string[] = [];
    for (; i < lines.length; i++) {
      const next = lines[i] ?? "";
      if (!next.trim() || FENCE.test(next) || HEADING.test(next) || QUOTE.test(next) || ITEM.test(next))
        break;
      if (paragraph.length && RULE.test(next)) break;
      paragraph.push(next.trim());
    }
    nodes.push({ type: "paragraph", content: parseInline(paragraph.join("\n")) });
  }
  return nodes;
}

/** The list that starts at line `start`: its items at that indent, each with the lines under it. */
function parseList(lines: string[], start: number): { node: AdfNode; next: number } {
  const first = ITEM.exec(lines[start] ?? "");
  const indent = first?.[1]?.length ?? 0;
  const ordered = /\d/.test(first?.[2] ?? "");
  const items: AdfNode[] = [];
  let i = start;
  while (i < lines.length) {
    const match = ITEM.exec(lines[i] ?? "");
    if (!match || (match[1]?.length ?? 0) !== indent || /\d/.test(match[2] ?? "") !== ordered) break;
    const contentIndent = indent + (match[2]?.length ?? 1) + 1;
    const body = [match[3] ?? ""];
    for (i++; i < lines.length; i++) {
      const next = lines[i] ?? "";
      if (!next.trim()) {
        // A blank line ends the list unless the item goes on under it.
        const after = lines.slice(i + 1).find((l) => l.trim());
        if (after === undefined || indentOf(after) <= indent) break;
        body.push("");
        continue;
      }
      if (indentOf(next) <= indent && (ITEM.test(next) || !body.at(-1))) break;
      body.push(indentOf(next) >= contentIndent ? next.slice(contentIndent) : next.trimStart());
    }
    items.push({ type: "listItem", content: parseBlocks(body) });
  }
  const order = Number(/\d+/.exec(first?.[2] ?? "")?.[0] ?? 1);
  return {
    node: {
      type: ordered ? "orderedList" : "bulletList",
      ...(ordered ? { attrs: { order } } : {}),
      content: items,
    },
    next: i,
  };
}

/** Inline Markdown: code, links, strong, emphasis and strike, and line breaks. */
function parseInline(text: string, marks: AdfMark[] = []): AdfNode[] {
  const nodes: AdfNode[] = [];
  let plain = "";
  const flush = () => {
    if (plain) nodes.push(textNode(plain, marks));
    plain = "";
  };
  let i = 0;
  while (i < text.length) {
    const rest = text.slice(i);
    let match: RegExpExecArray | null;
    if (rest.startsWith("\\") && rest.length > 1 && /[\\`*_[\]()~#>-]/.test(rest[1] ?? "")) {
      plain += rest[1] ?? "";
      i += 2;
    } else if (rest.startsWith("\n")) {
      flush();
      nodes.push({ type: "hardBreak" });
      i++;
    } else if ((match = /^`([^`]+)`/.exec(rest))) {
      flush();
      nodes.push(textNode(match[1] ?? "", [...marks, { type: "code" }]));
      i += match[0].length;
    } else if ((match = /^\[([^\]]+)\]\(([^)\s]+)\)/.exec(rest))) {
      flush();
      nodes.push(...parseInline(match[1] ?? "", [...marks, { type: "link", attrs: { href: match[2] } }]));
      i += match[0].length;
    } else if ((match = /^\*\*(.+?)\*\*/.exec(rest)) ?? (match = /^__(.+?)__/.exec(rest))) {
      flush();
      nodes.push(...parseInline(match[1] ?? "", [...marks, { type: "strong" }]));
      i += match[0].length;
    } else if ((match = /^~~(.+?)~~/.exec(rest))) {
      flush();
      nodes.push(...parseInline(match[1] ?? "", [...marks, { type: "strike" }]));
      i += match[0].length;
    } else if (
      (match = /^\*(?!\s)(.+?)(?<!\s)\*/.exec(rest)) ??
      (match = /^_(?!\s)(.+?)(?<!\s)_(?!\w)/.exec(/\w$/.test(plain) ? "" : rest))
    ) {
      flush();
      nodes.push(...parseInline(match[1] ?? "", [...marks, { type: "em" }]));
      i += match[0].length;
    } else {
      plain += rest[0] ?? "";
      i++;
    }
  }
  flush();
  return nodes;
}

/** A text node; ADF puts a link's mark first, as Jira's editor does, and the rest in order. */
function textNode(text: string, marks: AdfMark[]): AdfNode {
  if (!marks.length) return { type: "text", text };
  const sorted = [...marks].sort((a, b) => Number(b.type === "link") - Number(a.type === "link"));
  return { type: "text", text, marks: sorted };
}
