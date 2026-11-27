// The receiver's config, with the sandbox route's Vercel Sandbox adapter: the SDK authenticates
// with the deployment's OIDC token, so the function needs no Vercel token of its own.
import { Sandbox } from "@vercel/sandbox";
import { configFromEnv } from "../lib/receiver.ts";
import { vercelSandboxes } from "../lib/sandbox.ts";

export const config = () => configFromEnv(process.env, vercelSandboxes(Sandbox));
