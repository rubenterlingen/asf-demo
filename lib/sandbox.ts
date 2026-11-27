// The sandbox seam: where a subject's warm session lives, a VM ASF keeps per subject. Five verbs:
// getOrCreate a named sandbox with this run's egress, run a detached command in it, extend its
// idle time, stop it, and read the git bundle its commits are handed back in. The Vercel Sandbox
// adapter is below; the tests use an in-memory one (test/support/fake-sandbox.ts), and Azure's
// (#116) comes later. Node's own modules only: the adapter takes the SDK from its caller (web/).

/**
 * One host the sandbox may reach over TLS, and the headers its firewall sets on each request
 * there, so a credential never enters the VM. With `onlyWith`, the headers are set only on the
 * requests whose Authorization holds that dummy value: the VM's own token for that host.
 */
export type Egress = { host: string; headers?: Record<string, string>; onlyWith?: string };

export type SandboxOptions = {
  /** The hosts the VM may reach, and only those: this run's, as each run's credentials are new. */
  egress: Egress[];
  /** How long a new session stays up with no input. */
  idleMs: number;
  /**
   * Bash commands run once, in order, when the sandbox is created: its tools and its checkout. They
   * run as the sandbox's own user, as its agent does, so what they make is the agent's; one that
   * needs root says `sudo`.
   */
  setup: string[];
};

/** How getOrCreate found the sandbox: made new, resumed from its snapshot, or already running. */
export type Found = "created" | "resumed" | "running";

/** A file written into the VM before a command starts, by its absolute path. */
export type SandboxFile = { path: string; content: string };

export type Sandbox = {
  /**
   * Writes `files`, kills the command `replaces` names when it still runs, then starts `script`
   * in bash, detached, as the sandbox's own user. Returns the new command's ID.
   */
  run(script: string, options: { files: SandboxFile[]; replaces?: string }): Promise<string>;
  /** Keeps a running session up `ms` longer. */
  extend(ms: number): Promise<void>;
  /** Stops the session; a persistent sandbox's filesystem is kept for its next resume. */
  stop(): Promise<void>;
  /** The git bundle at `path` in the VM, or undefined when there is none. */
  readBundle(path: string): Promise<Uint8Array | undefined>;
};

export type Sandboxes = {
  /**
   * The sandbox named `name`, created with `options` when there is none, or resumed when it was
   * stopped, with `options.egress` in place either way.
   */
  getOrCreate(name: string, options: SandboxOptions): Promise<{ sandbox: Sandbox; found: Found }>;
};

/** The part of @vercel/sandbox's `Sandbox` class the adapter uses, as web/ passes it in. */
export type VercelSandboxClass = {
  getOrCreate(params: {
    name: string;
    persistent: true;
    timeout: number;
    networkPolicy: VercelNetworkPolicy;
    resume: true;
    onCreate: (sandbox: VercelSandbox) => Promise<void>;
    onResume: (sandbox: VercelSandbox) => Promise<void>;
  }): Promise<VercelSandbox>;
};

type VercelRule = { transform: { headers: Record<string, string> }[]; match?: VercelMatch };
type VercelMatch = { headers: { key: { exact: string }; value: { regex: string } }[] };
export type VercelNetworkPolicy = { allow: Record<string, VercelRule[]> };

type VercelSandbox = {
  runCommand(params: {
    cmd: string;
    args: string[];
    detached?: boolean;
  }): Promise<{ cmdId: string; exitCode: number | null; stderr(): Promise<string> }>;
  getCommand(cmdId: string): Promise<{ exitCode: number | null; kill(): Promise<void> }>;
  writeFiles(files: { path: string; content: string }[]): Promise<void>;
  readFileToBuffer(file: { path: string }): Promise<Uint8Array | null>;
  update(params: { networkPolicy: VercelNetworkPolicy }): Promise<unknown>;
  extendTimeout(ms: number): Promise<void>;
  stop(): Promise<unknown>;
};

/** RE2's escape for a literal. */
const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The egress as Vercel's network policy: a host's transform, with `onlyWith` as a match on the
 * Authorization header; every other domain is denied.
 */
export function networkPolicy(egress: Egress[]): VercelNetworkPolicy {
  const rules = (rule: Egress): VercelRule[] => {
    if (!rule.headers) return [];
    const transform = [{ headers: rule.headers }];
    if (!rule.onlyWith) return [{ transform }];
    const match = {
      headers: [{ key: { exact: "authorization" }, value: { regex: `.*${literal(rule.onlyWith)}.*` } }],
    };
    return [{ match, transform }];
  };
  return { allow: Object.fromEntries(egress.map((rule) => [rule.host, rules(rule)])) };
}

/** The Vercel Sandbox adapter: one persistent, named sandbox per subject. */
export function vercelSandboxes(Sandbox: VercelSandboxClass): Sandboxes {
  return {
    async getOrCreate(name, options) {
      const seen: { found: Found } = { found: "running" };
      const policy = networkPolicy(options.egress);
      const sandbox = await Sandbox.getOrCreate({
        name,
        persistent: true,
        timeout: options.idleMs,
        networkPolicy: policy,
        resume: true,
        onCreate: async (created) => {
          seen.found = "created";
          for (const command of options.setup) {
            const done = await created.runCommand({ cmd: "bash", args: ["-c", command] });
            if (done.exitCode !== 0) throw new Error(`Setup failed: ${command}: ${await done.stderr()}`);
          }
        },
        onResume: () => {
          seen.found = "resumed";
          return Promise.resolve();
        },
      });
      // A sandbox that was there keeps the policy it was made with: this run's credentials replace it.
      if (seen.found !== "created") await sandbox.update({ networkPolicy: policy });
      return { sandbox: adapt(sandbox), found: seen.found };
    },
  };
}

function adapt(sandbox: VercelSandbox): Sandbox {
  return {
    async run(script, { files, replaces }) {
      if (replaces) {
        const old = await sandbox.getCommand(replaces).catch(() => undefined);
        if (old?.exitCode === null) await old.kill();
      }
      if (files.length) await sandbox.writeFiles(files);
      const command = await sandbox.runCommand({ cmd: "bash", args: ["-c", script], detached: true });
      return command.cmdId;
    },
    extend: (ms) => sandbox.extendTimeout(ms),
    async stop() {
      await sandbox.stop();
    },
    async readBundle(path) {
      return (await sandbox.readFileToBuffer({ path })) ?? undefined;
    },
  };
}
