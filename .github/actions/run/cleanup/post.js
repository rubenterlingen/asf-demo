// Runs lib/finish.ts with this runner's Node 24, which strips TypeScript types without a flag.
import { spawnSync } from "node:child_process";

const finish = `${process.env.GITHUB_WORKSPACE}/lib/finish.ts`;
const { status } = spawnSync(process.execPath, [finish], { stdio: "inherit" });
process.exit(status ?? 1);
