import path from "node:path";
import type { NextConfig } from "next";

// The root is the repo, so the app can import ../lib directly: Turbopack resolves nothing outside it.
const config: NextConfig = { turbopack: { root: path.join(import.meta.dirname, "..") } };

export default config;
