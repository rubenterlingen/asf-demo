// Jira's webhook deliveries as the router's triggers: a ticket's label changes and edits, from its
// changelog, and its comments, in the names of GitHub's events (lib/trigger.ts), so the router
// reads them as it reads GitHub's. Node's own modules only: the webhook receiver uses it.

/** The part of a Jira webhook's payload the router's triggers are made from. */
export type JiraWebhook = {
  webhookEvent?: string;
  user?: { accountId?: string };
  issue?: {
    key?: string;
    self?: string;
    fields?: { labels?: string[]; project?: { key?: string } };
  };
  changelog?: { items?: { field?: string; fromString?: string | null; toString?: string | null }[] };
  comment?: { id?: string; author?: { accountId?: string }; updateAuthor?: { accountId?: string } };
};

/** One trigger for the router, as its JSON has it (lib/trigger.ts parseTrigger), without its repo. */
export type JiraTrigger = {
  number: string;
  kind: "ticket";
  event: string;
  action: string;
  actor: string;
  label: string | null;
  comment_id: number | null;
};

const labelsOf = (text: string | null | undefined): string[] => (text ?? "").split(/\s+/).filter(Boolean);

/**
 * The ticket a delivery is about, with its project and site, and the router's triggers for it: one
 * per label added (`issues labeled`) or taken off (`unlabeled`), one `issues edited` for a change
 * to the title or body, and `issue_comment created` or `edited` for a comment. Undefined for a
 * delivery about no ticket; no triggers for one that changes nothing the factory reads.
 */
export function jiraTriggers(
  webhook: JiraWebhook,
): { key: string; project: string; site: string | undefined; triggers: JiraTrigger[] } | undefined {
  const key = webhook.issue?.key;
  if (!key) return undefined;
  const project = webhook.issue?.fields?.project?.key ?? key.replace(/-\d+$/, "");
  const site = webhook.issue?.self ? new URL(webhook.issue.self).host : undefined;
  const base = { number: key, kind: "ticket" as const, label: null, comment_id: null };
  const actor = webhook.user?.accountId ?? "";
  const triggers: JiraTrigger[] = [];
  const labelled = (action: "labeled" | "unlabeled", labels: string[]) =>
    labels.map((label) => ({ ...base, event: "issues", action, actor, label }));

  switch (webhook.webhookEvent) {
    case "jira:issue_created":
      triggers.push(...labelled("labeled", webhook.issue?.fields?.labels ?? []));
      break;
    case "jira:issue_updated": {
      const items = webhook.changelog?.items ?? [];
      for (const item of items.filter((i) => i.field === "labels")) {
        const from = labelsOf(item.fromString);
        const to = labelsOf(item.toString);
        triggers.push(
          ...labelled(
            "labeled",
            to.filter((l) => !from.includes(l)),
          ),
        );
        triggers.push(
          ...labelled(
            "unlabeled",
            from.filter((l) => !to.includes(l)),
          ),
        );
      }
      if (items.some((i) => i.field === "summary" || i.field === "description")) {
        triggers.push({ ...base, event: "issues", action: "edited", actor });
      }
      break;
    }
    case "comment_created":
    case "comment_updated": {
      const created = webhook.webhookEvent === "comment_created";
      const by = created ? webhook.comment?.author : webhook.comment?.updateAuthor;
      triggers.push({
        ...base,
        event: "issue_comment",
        action: created ? "created" : "edited",
        actor: by?.accountId ?? actor,
        comment_id: Number(webhook.comment?.id) || null,
      });
      break;
    }
  }
  return { key, project, site, triggers };
}
