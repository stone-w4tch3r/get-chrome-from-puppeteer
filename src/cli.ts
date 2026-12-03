#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { getChrome } from "./index.js";

const HELP = `Usage: [npx] get-chrome-from-puppeteer [version] [options]

Arguments:
  version              Chrome version (default: "stable", or "latest" with --chromium)
                       Examples: stable, canary, beta, latest, 130, 130.0.6723.58

Options:
  --json               Output as JSON { executablePath, buildId }
  --update             Check for a newer channel or milestone build
  --install-deps       Install system dependencies (Debian/Ubuntu, needs root)
  --cache-dir <path>   Custom cache directory
  --base-url <url>     Custom download mirror URL
  --quiet, -q          Suppress download progress output
  --path-only          Only print path if installed, don't download
  --chromium           Install Chromium instead of Chrome for Testing
  --help, -h           Show help
  --version, -v        Show package version

Environment:
  GET_CHROME_VERSION       Chrome version (same as positional arg)
  GET_CHROME_UPDATE        Set to "1" or "true" to check for a newer build
  GET_CHROME_INSTALL_DEPS  Set to "1" or "true" to install system deps
  GET_CHROME_CACHE_DIR     Custom cache directory
  GET_CHROME_BASE_URL      Custom download mirror URL
  GET_CHROME_QUIET         Set to "1" or "true" to suppress progress
  GET_CHROME_PATH_ONLY     Set to "1" or "true" to skip download
  GET_CHROME_CHROMIUM      Set to "1" or "true" to install Chromium
  GET_CHROME_JSON          Set to "1" or "true" for JSON output`;

function getPackageVersion(): string {
  const pkgPath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "package.json",
  );
  const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as {
    version: string;
  };
  return pkg.version;
}

const envBool = (v: string | undefined): boolean => v === "1" || v === "true";
let jsonOutput = envBool(process.env["GET_CHROME_JSON"]) ||
  process.argv.slice(2).includes("--json");

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    options: {
      json: { type: "boolean", default: false },
      update: { type: "boolean", default: false },
      "install-deps": { type: "boolean", default: false },
      "cache-dir": { type: "string" },
      "base-url": { type: "string" },
      quiet: { type: "boolean", default: false, short: "q" },
      "path-only": { type: "boolean", default: false },
      chromium: { type: "boolean", default: false },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
    allowPositionals: true,
  });

  jsonOutput = values.json || envBool(process.env["GET_CHROME_JSON"]);

  if (values.help) {
    console.log(HELP);
    return;
  }

  if (values.version) {
    console.log(getPackageVersion());
    return;
  }

  if (positionals.length > 1) {
    throw new Error("Expected at most one positional version argument");
  }

  const chromeVersion =
    positionals[0] ?? process.env["GET_CHROME_VERSION"];

  const result = await getChrome({
    version: chromeVersion,
    update: values.update || envBool(process.env["GET_CHROME_UPDATE"]),
    installDeps:
      values["install-deps"] || envBool(process.env["GET_CHROME_INSTALL_DEPS"]),
    cacheDir: values["cache-dir"] ?? process.env["GET_CHROME_CACHE_DIR"],
    baseUrl: values["base-url"] ?? process.env["GET_CHROME_BASE_URL"],
    quiet: values.quiet || envBool(process.env["GET_CHROME_QUIET"]),
    pathOnly:
      values["path-only"] || envBool(process.env["GET_CHROME_PATH_ONLY"]),
    chromium: values.chromium || envBool(process.env["GET_CHROME_CHROMIUM"]),
  });

  if (jsonOutput) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(result.executablePath);
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Error: ${message}\n`);
  if (jsonOutput) {
    console.log(JSON.stringify({ error: message }));
  }
  process.exitCode = 1;
});
