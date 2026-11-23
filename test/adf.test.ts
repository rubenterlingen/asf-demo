// Jira's rich text (ADF) as Markdown for the agent's prompt, and the agent's Markdown as ADF for
// Jira: what tickets use, both ways.
import assert from "node:assert/strict";
import { test } from "node:test";
import { adfToMarkdown, markdownToAdf, type AdfDoc, type AdfNode } from "../lib/adf.ts";

const doc = (...content: AdfNode[]): AdfDoc => ({ type: "doc", version: 1, content });
const p = (...content: AdfNode[]): AdfNode => ({ type: "paragraph", content });
const text = (value: string, ...marks: AdfNode["marks"] & object): AdfNode =>
  marks.length ? { type: "text", text: value, marks } : { type: "text", text: value };

test("a Jira ticket's body reads as Markdown: headings, lists, code, links, emphasis, mentions as @Name", () => {
  const body = doc(
    { type: "heading", attrs: { level: 2 }, content: [text("Goal")] },
    p(
      text("Ask "),
      { type: "mention", attrs: { id: "5b10ac8d82e05b22cc7d4ef5", text: "@Ruben Terlingen" } },
      text(" about the "),
      text("blue", { type: "strong" }),
      text(" header, "),
      text("soon", { type: "em" }),
      text(", see "),
      text("the docs", { type: "link", attrs: { href: "https://example.com/docs" } }),
      text(" and run "),
      text("npm test", { type: "code" }),
      text("."),
    ),
    {
      type: "bulletList",
      content: [
        { type: "listItem", content: [p(text("One"))] },
        {
          type: "listItem",
          content: [
            p(text("Two")),
            {
              type: "orderedList",
              attrs: { order: 1 },
              content: [{ type: "listItem", content: [p(text("Two a"))] }],
            },
          ],
        },
      ],
    },
    { type: "codeBlock", attrs: { language: "ts" }, content: [text("const a = 1;\nconst b = 2;")] },
    { type: "blockquote", content: [p(text("Quoted."))] },
    { type: "rule" },
  );

  assert.equal(
    adfToMarkdown(body),
    [
      "## Goal",
      "",
      "Ask @Ruben Terlingen about the **blue** header, *soon*, see [the docs](https://example.com/docs) and run `npm test`.",
      "",
      "- One",
      "- Two",
      "",
      "  1. Two a",
      "",
      "```ts",
      "const a = 1;",
      "const b = 2;",
      "```",
      "",
      "> Quoted.",
      "",
      "---",
    ].join("\n"),
  );
});

test("a node the converter doesn't know reads as its text", () => {
  const body = doc(
    {
      type: "panel",
      attrs: { panelType: "info" },
      content: [p(text("Inside a panel."))],
    },
    p(text("A "), { type: "status", attrs: { text: "DONE" } }, text(" status and "), {
      type: "emoji",
      attrs: { shortName: ":smile:", text: "😄" },
    }),
    { type: "mediaSingle", content: [{ type: "media", attrs: { id: "x" } }] },
  );

  assert.equal(adfToMarkdown(body), "Inside a panel.\n\nA  status and 😄");
  assert.equal(adfToMarkdown(null), "");
});

test("the agent's Markdown posts as ADF: paragraphs, line breaks, headings, lists, code, links, emphasis", () => {
  assert.deepEqual(
    markdownToAdf(
      "## Plan\n\nI'll build **the header** in *blue*.\nSee [the ticket](https://example.com/t), and `npm test`.\n\n- One\n- Two\n  - Two a\n\n1. First\n2. Second\n\n```sh\nnpm test\n```",
    ),
    doc(
      { type: "heading", attrs: { level: 2 }, content: [text("Plan")] },
      p(
        text("I'll build "),
        text("the header", { type: "strong" }),
        text(" in "),
        text("blue", { type: "em" }),
        text("."),
        { type: "hardBreak" },
        text("See "),
        text("the ticket", { type: "link", attrs: { href: "https://example.com/t" } }),
        text(", and "),
        text("npm test", { type: "code" }),
        text("."),
      ),
      {
        type: "bulletList",
        content: [
          { type: "listItem", content: [p(text("One"))] },
          {
            type: "listItem",
            content: [
              p(text("Two")),
              { type: "bulletList", content: [{ type: "listItem", content: [p(text("Two a"))] }] },
            ],
          },
        ],
      },
      {
        type: "orderedList",
        attrs: { order: 1 },
        content: [
          { type: "listItem", content: [p(text("First"))] },
          { type: "listItem", content: [p(text("Second"))] },
        ],
      },
      { type: "codeBlock", attrs: { language: "sh" }, content: [text("npm test")] },
    ),
  );
});

test("Markdown survives the round trip through ADF, and ADF the round trip through Markdown", () => {
  const markdown = [
    "# Goal",
    "",
    "A **bold**, *em*, ~~struck~~ and [linked **strong**](https://example.com) line,",
    "then a `code` break.",
    "",
    "- One",
    "- Two",
    "",
    "  1. Two a",
    "  2. Two b",
    "",
    "3. Three",
    "4. Four",
    "",
    "> A quote.",
    "",
    "```",
    "plain code",
    "```",
    "",
    "---",
    "",
    "The end.",
  ].join("\n");
  assert.equal(adfToMarkdown(markdownToAdf(markdown)), markdown);

  const adf = markdownToAdf(markdown);
  assert.deepEqual(markdownToAdf(adfToMarkdown(adf)), adf);
});

test("a mention reads as @Display Name and posts back as that text", () => {
  const body = doc(p({ type: "mention", attrs: { id: "abc", text: "Ruben" } }, text(", go?")));

  assert.equal(adfToMarkdown(body), "@Ruben, go?");
  assert.deepEqual(markdownToAdf("@Ruben, go?"), doc(p(text("@Ruben, go?"))));
});
