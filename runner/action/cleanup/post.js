// Runs runner/bin/end.ts with this runner's Node 24, which strips TypeScript types without a flag.
import { spawnSync } from "node:child_process";

const input = (name) => process.env[`INPUT_${name.toUpperCase()}`] ?? "";
const env = {
  ...process.env,
  ASF_TASK: input("task"),
  ASF_REPO: input("repo"),
  ASF_NUMBER: input("number"),
  ASF_INTERRUPTIBLE: input("interruptible"),
  ASF_TRY: input("try"),
  ASF_APP_CLIENT_ID: input("app_client_id"),
  ASF_APP_PRIVATE_KEY: input("app_private_key"),
  ASF_ACTIONS_TOKEN: input("actions_token"),
  KV_REST_API_URL: input("redis_url"),
  KV_REST_API_TOKEN: input("redis_token"),
  JIRA_EMAIL: input("jira_email"),
  JIRA_API_TOKEN: input("jira_api_token"),
};
const end = `${process.env.GITHUB_WORKSPACE}/runner/bin/end.ts`;
const { status } = spawnSync(process.execPath, [end], { stdio: "inherit", env });
process.exitCode = status ?? 1;
