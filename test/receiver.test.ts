// The webhook receiver's config, as Vercel's environment sets it. The receiver takes Jira's
// webhook alone: test/jira.test.ts has its deliveries.
import assert from "node:assert/strict";
import { test } from "node:test";
import { configFromEnv, type ReceiverConfig } from "../lib/receiver.ts";
import { FACTORY_REPO, CLIENT_ID } from "./support/fake-github.ts";

test("the receiver's config comes from Vercel's environment, and names what's missing", () => {
  const env = {
    FACTORY_APP_CLIENT_ID: CLIENT_ID,
    FACTORY_APP_PRIVATE_KEY: "key",
    FACTORY_REPO: FACTORY_REPO,
  };

  assert.deepEqual(configFromEnv(env), {
    clientId: CLIENT_ID,
    privateKey: "key",
    factoryRepo: FACTORY_REPO,
    ref: "main",
    apiUrl: "https://api.github.com",
    env,
  });
  assert.equal(configFromEnv({ ...env, FACTORY_REF: "speed" }).ref, "speed");
  assert.equal(configFromEnv({ ...env, JIRA_WEBHOOK_SECRET: "jira" }).jiraSecret, "jira");
  assert.throws(() => configFromEnv({ ...env, FACTORY_REPO: "" }), /FACTORY_REPO is not set/);
});

test("the receiver reads each setting by its FACTORY_ name, and by its old ASF_ name when that's unset", () => {
  const base = {};
  const renamed = {
    ...base,
    FACTORY_APP_CLIENT_ID: "new-id",
    FACTORY_APP_PRIVATE_KEY: "new-key",
    FACTORY_REPO: "rubenterlingen/factory",
    FACTORY_REF: "next",
  };
  const old = {
    ...base,
    ASF_APP_CLIENT_ID: "old-id",
    ASF_APP_PRIVATE_KEY: "old-key",
    ASF_REPO: "rubenterlingen/asf-demo",
    ASF_REF: "speed",
  };
  const pick = ({ clientId, privateKey, factoryRepo, ref }: ReceiverConfig) => ({
    clientId,
    privateKey,
    factoryRepo,
    ref,
  });

  assert.deepEqual(pick(configFromEnv(renamed)), {
    clientId: "new-id",
    privateKey: "new-key",
    factoryRepo: "rubenterlingen/factory",
    ref: "next",
  });
  assert.deepEqual(pick(configFromEnv(old)), {
    clientId: "old-id",
    privateKey: "old-key",
    factoryRepo: "rubenterlingen/asf-demo",
    ref: "speed",
  });
  assert.deepEqual(
    pick(configFromEnv({ ...old, ...renamed })),
    pick(configFromEnv(renamed)),
    "the new name wins",
  );
  assert.deepEqual(
    pick(configFromEnv({ ...old, FACTORY_REPO: "" })).factoryRepo,
    "rubenterlingen/asf-demo",
    "an empty one is unset",
  );
  assert.throws(() => configFromEnv(base), /FACTORY_APP_CLIENT_ID is not set/);
});
