// A local HTTP server that answers Upstash's Redis REST API from memory: a command is a JSON array
// POSTed to the root with `Authorization: Bearer <token>`. It knows the commands ASF sends: lib/lock.ts's, and the lists of lib/tools/store.ts.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export const REDIS_TOKEN = "redis-token";

export class FakeRedis {
  /** Each key's value and when it expires, in ms. */
  readonly keys = new Map<string, { value: string; expiresAt: number }>();
  /** The commands sent, in order, as their words joined by spaces. */
  readonly commands: string[] = [];
  url = "";
  /** Makes every command fail with a 503 that isn't JSON, as an outage would. */
  down = false;
  /** Makes this many commands fail with a 503 first, as a short outage would. */
  failNext = 0;

  private server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => {
      const answer = (status: number, json: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(json));
      };
      if (req.headers.authorization !== `Bearer ${REDIS_TOKEN}`) {
        answer(401, { error: "Unauthorized" });
        return;
      }
      if (this.down || this.failNext > 0) {
        if (this.failNext > 0) this.failNext--;
        res.writeHead(503, { "content-type": "text/plain" });
        res.end("Service Unavailable");
        return;
      }
      const command = JSON.parse(body) as string[];
      this.commands.push(command.join(" "));
      try {
        answer(200, { result: this.run(command) });
      } catch (error) {
        answer(400, { error: String(error) });
      }
    });
  });

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${String((this.server.address() as AddressInfo).port)}`;
    return this;
  }

  async stop(): Promise<void> {
    await new Promise((resolve) => this.server.close(resolve));
  }

  /** The value of `key`, unless it expired. */
  get(key: string): string | null {
    const entry = this.keys.get(key);
    if (!entry || entry.expiresAt <= Date.now()) return null;
    return entry.value;
  }

  /** A list's values, as RPUSH keeps it; empty when there is none. */
  list(key: string): string[] {
    const value = this.get(key);
    return value === null ? [] : (JSON.parse(value) as string[]);
  }

  private run([name = "", ...args]: string[]): unknown {
    switch (name.toUpperCase()) {
      case "SET": {
        const [key = "", value = ""] = args;
        const flags = args.slice(2).map((a) => a.toUpperCase());
        const px = flags.indexOf("PX");
        const ttl = px >= 0 ? Number(args[2 + px + 1]) : Infinity;
        if (flags.includes("NX") && this.get(key) !== null) return null;
        this.keys.set(key, { value, expiresAt: Date.now() + ttl });
        return "OK";
      }
      case "GET":
        return this.get(args[0] ?? "");
      case "DEL":
        return args.filter((key) => this.keys.delete(key)).length;
      case "PEXPIRE": {
        const [key = "", ms = ""] = args;
        const entry = this.keys.get(key);
        if (!entry || this.get(key) === null) return 0;
        entry.expiresAt = Date.now() + Number(ms);
        return 1;
      }
      case "RPUSH": {
        const [key = "", ...values] = args;
        const list = this.list(key);
        list.push(...values);
        const expiresAt = this.keys.get(key)?.expiresAt ?? Infinity;
        this.keys.set(key, {
          value: JSON.stringify(list),
          expiresAt: this.get(key) === null ? Infinity : expiresAt,
        });
        return list.length;
      }
      case "LRANGE": {
        const [key = "", start = "0", stop = "-1"] = args;
        const list = this.list(key);
        return list.slice(Number(start), Number(stop) === -1 ? undefined : Number(stop) + 1);
      }
      case "EVAL": {
        // The scripts ASF sends: when ARGV[1] holds KEYS[1], delete it, or renew it for ARGV[2] ms.
        const [script = "", , key = "", owner = "", ms = ""] = args;
        if (!script.includes('redis.call("get", KEYS[1]) == ARGV[1]')) throw new Error("Unknown script");
        if (this.get(key) !== owner) return 0;
        if (script.includes('redis.call("del", KEYS[1])')) {
          this.keys.delete(key);
        } else if (script.includes('redis.call("pexpire", KEYS[1], ARGV[2])')) {
          this.keys.set(key, { value: owner, expiresAt: Date.now() + Number(ms) });
        } else {
          throw new Error("Unknown script");
        }
        return 1;
      }
      default:
        throw new Error(`ERR unknown command '${name}'`);
    }
  }
}
