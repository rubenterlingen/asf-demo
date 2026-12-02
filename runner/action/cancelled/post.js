// The job was cancelled: by a person, or by its timeout. The run step records a cancel's signal
// itself as it reaches it (runner/run.ts); one before that step started is recorded here.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const file = join(process.env.RUNNER_TEMP ?? "", "factory-cancelled");
if (process.env.RUNNER_TEMP && !existsSync(file)) writeFileSync(file, `cancelled ${String(Date.now())}`);
