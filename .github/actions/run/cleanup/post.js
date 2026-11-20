// Runs bin/end.ts with this runner's Node 24, which strips TypeScript types without a flag.
import { spawnSync } from "node:child_process";

const input = (name) => process.env[`INPUT_${name.toUpperCase()}`] ?? "";
const env = {
  ...process.env,
  ASF_TASK: input("task"),
  ASF_REPO: input("repo"),
  ASF_NUMBER: input("number"),
  ASF_INTERRUPTIBLE: input("interruptible"),
  ASF_TOKEN: input("token"),
  ASF_APP_SLUG: input("app_slug"),
  ASF_DISPATCH_TOKEN: input("dispatch_token"),
};
const end = `${process.env.GITHUB_WORKSPACE}/bin/end.ts`;
const { status } = spawnSync(process.execPath, [end], { stdio: "inherit", env });
process.exitCode = status ?? 1;
