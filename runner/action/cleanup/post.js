// Runs runner/bin/end.ts with this runner's Node 24, which strips TypeScript types without a flag.
import { spawnSync } from "node:child_process";

const input = (name) => process.env[`INPUT_${name.toUpperCase()}`] ?? "";
const env = {
  ...process.env,
  FACTORY_REPO: input("repo"),
  FACTORY_NUMBER: input("number"),
  FACTORY_TRY: input("try"),
  FACTORY_APP_CLIENT_ID: input("app_client_id"),
  FACTORY_APP_PRIVATE_KEY: input("app_private_key"),
  JIRA_EMAIL: input("jira_email"),
  JIRA_API_TOKEN: input("jira_api_token"),
};
const end = `${process.env.GITHUB_WORKSPACE}/runner/bin/end.ts`;
const { status } = spawnSync(process.execPath, [end], { stdio: "inherit", env });
process.exitCode = status ?? 1;
