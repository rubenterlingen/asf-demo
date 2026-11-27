// The sandbox seam's in-memory adapter (lib/sandbox.ts): named sandboxes that record what ASF did
// to them. A test plays the VM: it reads a command's files and the egress headers the firewall
// would add, and calls the asf function with them.
import type { Egress, Found, Sandbox, SandboxFile, SandboxOptions, Sandboxes } from "../../lib/sandbox.ts";

export type FakeCommand = { id: string; script: string; files: SandboxFile[]; killed: boolean };

export class FakeSandbox implements Sandbox {
  readonly name: string;
  options: SandboxOptions;
  readonly commands: FakeCommand[] = [];
  readonly extended: number[] = [];
  running = true;
  /** How many times getOrCreate found it, by how. */
  readonly found: Found[] = ["created"];
  bundle: Uint8Array | undefined;

  constructor(name: string, options: SandboxOptions) {
    this.name = name;
    this.options = options;
  }

  run(script: string, { files, replaces }: { files: SandboxFile[]; replaces?: string }): Promise<string> {
    const old = this.commands.find((c) => c.id === replaces);
    if (old) old.killed = true;
    const id = `cmd-${this.name}-${String(this.commands.length + 1)}`;
    this.commands.push({ id, script, files, killed: false });
    return Promise.resolve(id);
  }

  extend(ms: number): Promise<void> {
    this.extended.push(ms);
    return Promise.resolve();
  }

  stop(): Promise<void> {
    this.running = false;
    return Promise.resolve();
  }

  readBundle(): Promise<Uint8Array | undefined> {
    return Promise.resolve(this.bundle);
  }

  /** The headers the firewall sets on a request to `host` that carries `authorization`. */
  headersFor(host: string, authorization = ""): Record<string, string> {
    const rule = this.options.egress.find((e: Egress) => e.host === host);
    if (!rule) throw new Error(`The sandbox may not reach ${host}.`);
    if (rule.onlyWith && !authorization.includes(rule.onlyWith)) return {};
    return rule.headers ?? {};
  }

  /** The newest command's file at `path`. */
  file(path: string): string {
    const file = this.commands.at(-1)?.files.find((f) => f.path === path);
    if (!file) throw new Error(`No file ${path} in ${this.name}'s newest command.`);
    return file.content;
  }
}

export class FakeSandboxes implements Sandboxes {
  readonly all = new Map<string, FakeSandbox>();
  /** Makes getOrCreate fail, as when Vercel's API errors. */
  failing = false;

  getOrCreate(name: string, options: SandboxOptions): Promise<{ sandbox: Sandbox; found: Found }> {
    if (this.failing) return Promise.reject(new Error("Sandbox API is down"));
    const known = this.all.get(name);
    if (!known) {
      const sandbox = new FakeSandbox(name, options);
      this.all.set(name, sandbox);
      return Promise.resolve({ sandbox, found: "created" });
    }
    const found: Found = known.running ? "running" : "resumed";
    known.running = true;
    known.options = { ...known.options, egress: options.egress };
    known.found.push(found);
    return Promise.resolve({ sandbox: known, found });
  }

  /** The one sandbox there is. */
  get only(): FakeSandbox {
    const [sandbox, ...more] = this.all.values();
    if (!sandbox || more.length) throw new Error(`${String(this.all.size)} sandboxes, not one.`);
    return sandbox;
  }
}
