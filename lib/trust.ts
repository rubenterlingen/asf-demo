// Trusted targets: the target repos whose own agent instructions and skills (AGENTS.md, CLAUDE.md,
// .github/copilot-instructions.md, .claude/ and .agents/ skills) the agent loads. On any other
// target they are data the agent may read; ASF's own, from the home folder, load on every target.

/** asf-demo's ID: by default the only trusted target. */
export const DEFAULT_TRUSTED_REPO_IDS = "1465190280";

/**
 * The trusted targets' repo IDs, from ASF_TRUSTED_REPO_IDS: comma-separated numbers. IDs, not
 * names, as a repo keeps its ID through a rename and no one else can claim it. Unset or empty
 * means the default.
 */
export function trustedRepoIds(value = process.env.ASF_TRUSTED_REPO_IDS): number[] {
  const list = value?.trim() ? value : DEFAULT_TRUSTED_REPO_IDS;
  return list.split(",").map((entry) => {
    const id = entry.trim();
    if (!/^\d+$/.test(id)) throw new Error(`ASF_TRUSTED_REPO_IDS holds repo IDs, not '${id}'.`);
    return Number(id);
  });
}

/** Whether the repo GitHub reports for the subject is a trusted target, and the line Begin logs on it. */
export function trustOf(
  repo: { id: number; name: string },
  trusted: number[],
): { trusted: boolean; line: string } {
  const named = `${repo.name} (${String(repo.id)})`;
  return trusted.includes(repo.id)
    ? {
        trusted: true,
        line: `${named} is a trusted target: the agent loads its own instructions and skills.`,
      }
    : {
        trusted: false,
        line: `${named} isn't a trusted target: its own instructions and skills are data to the agent.`,
      };
}
