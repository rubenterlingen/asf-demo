// Runs runner/bin/end.ts with this runner's Node 24, which strips TypeScript types without a flag.
import { spawnSync } from "node:child_process";

const input = (name) => process.env[`INPUT_${name.toUpperCase()}`] ?? "";
const env = {
  ...process.env,
  FACTORY_TASK: input("task"),
  FACTORY_REPO: input("repo"),
  FACTORY_NUMBER: input("number"),
  FACTORY_INTERRUPTIBLE: input("interruptible"),
  FACTORY_TRY: input("try"),
  FACTORY_APP_CLIENT_ID: input("app_client_id"),
  FACTORY_APP_PRIVATE_KEY: input("app_private_key"),
  FACTORY_ACTIONS_TOKEN: input("actions_token"),
  KV_REST_API_URL: input("redis_url"),
  KV_REST_API_TOKEN: input("redis_token"),
  JIRA_EMAIL: input("jira_email"),
  JIRA_API_TOKEN: input("jira_api_token"),
};
const end = `${process.env.GITHUB_WORKSPACE}/runner/bin/end.ts`;
const { status } = spawnSync(process.execPath, [end], { stdio: "inherit", env });
process.exitCode = status ?? 1;
