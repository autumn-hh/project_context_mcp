import { existsSync, readFileSync } from "node:fs";

export const PACKAGE_VERSION = (JSON.parse(
  readFileSync(existsSync(new URL("../package.json", import.meta.url)) ? new URL("../package.json", import.meta.url) : new URL("../../package.json", import.meta.url), "utf8"),
) as { version: string }).version;
