import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { setTimeout as delay } from "node:timers/promises";

import { lock } from "proper-lockfile";

import {
  Browser,
  Cache,
  DefaultProvider,
  type Metadata,
  detectBrowserPlatform,
  resolveBuildId,
} from "@puppeteer/browsers";

export interface GetChromeOptions {
  /** Chrome version: "stable" (default), "canary", "beta", "dev", "130", "130.0.6723.58" */
  version?: string;
  /** Refresh the requested channel or milestone if a newer build is available. Default: false */
  update?: boolean;
  /** Custom cache directory. Default: system-appropriate cache dir */
  cacheDir?: string;
  /** Install system-level dependencies (Debian/Ubuntu only, requires root). Default: false */
  installDeps?: boolean;
  /** Custom download base URL (e.g. corporate mirror). Default: Google's CDN */
  baseUrl?: string;
  /** Suppress download progress output. Default: false */
  quiet?: boolean;
  /** Only return path if already installed, don't download. Default: false */
  pathOnly?: boolean;
  /** Install Chromium instead of Chrome for Testing. Default: false */
  chromium?: boolean;
}

export interface GetChromeResult {
  executablePath: string;
  buildId: string;
}

function getDefaultCacheDir(): string {
  const homeDir = os.homedir();
  switch (os.platform()) {
    case "darwin":
      return path.join(homeDir, "Library", "Caches", "puppeteer-browsers");
    case "win32":
      return path.join(
        process.env["LOCALAPPDATA"] ||
          path.join(homeDir, "AppData", "Local"),
        "puppeteer-browsers",
      );
    default:
      return path.join(
        process.env["XDG_CACHE_HOME"] || path.join(homeDir, ".cache"),
        "puppeteer-browsers",
      );
  }
}

async function isExecutable(executablePath: string): Promise<boolean> {
  try {
    if (!(await stat(executablePath)).isFile()) return false;
    await access(
      executablePath,
      process.platform === "win32" ? constants.F_OK : constants.X_OK,
    );
    return true;
  } catch (error) {
    if (
      error instanceof Error && "code" in error &&
      ["ENOENT", "ENOTDIR", "EACCES"].includes(String(error.code))
    ) {
      return false;
    }
    throw error;
  }
}

function readMetadata(cache: Cache, browser: Browser): Metadata {
  const metadata = cache.readMetadata(browser);
  if (!metadata || !metadata.aliases || typeof metadata.aliases !== "object" ||
      Array.isArray(metadata.aliases)) {
    throw new Error("Invalid browser cache metadata");
  }
  return metadata;
}

async function writeMetadata(cache: Cache, browser: Browser, metadata: Metadata): Promise<void> {
  const target = cache.metadataFile(browser);
  const temporary = `${target}.${randomUUID()}.tmp`;
  await mkdir(cache.browserRoot(browser), { recursive: true });
  try {
    await writeFile(temporary, JSON.stringify(metadata, null, 2), { flag: "wx" });
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function lockCache(browserRoot: string): Promise<() => Promise<void>> {
  for (;;) {
    try {
      return await lock(browserRoot, { realpath: false });
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ELOCKED")) throw error;
      await delay(100);
    }
  }
}

function installInWorker(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    // Keep the lock heartbeat running while Puppeteer invokes synchronous setup tools.
    const worker = new Worker(new URL("./install-worker.js", import.meta.url), {
      argv: args, execArgv: [],
    });
    let result: unknown;
    let failure: Error | undefined;
    worker.once("message", (message: unknown) => { result = message; });
    worker.once("error", (error) => { failure = error; });
    worker.once("exit", (code) => {
      if (failure) reject(failure);
      else if (code !== 0 || typeof result !== "string") {
        reject(new Error(`Browser installer exited without a result (code ${code})`));
      } else resolve(result);
    });
  });
}

export async function getChrome(
  options?: GetChromeOptions,
): Promise<GetChromeResult> {
  const isChromium = options?.chromium ?? false;
  const browser = isChromium ? Browser.CHROMIUM : Browser.CHROME;
  const defaultVersion = isChromium ? "latest" : "stable";
  const version = options?.version ?? defaultVersion;
  const update = options?.update ?? false;
  const cacheDir = path.resolve(options?.cacheDir ?? getDefaultCacheDir());

  const platform = detectBrowserPlatform();
  if (!platform) {
    throw new Error("Unable to detect browser platform");
  }

  if (!/^(?:stable|beta|dev|canary|latest|\d+(?:\.\d+){0,3})$/.test(version)) {
    throw new Error(`Invalid ${browser} version: ${version}`);
  }
  const cache = new Cache(cacheDir);
  const buildPattern = isChromium ? /^\d+$/ : /^\d+\.\d+\.\d+\.\d+$/;
  const exactVersion = buildPattern.test(version);
  // Selector aliases are platform-specific so shared caches cannot cross platforms.
  const alias = `get-chrome:${platform}:${version}`;
  const cachedBuild = (): string | undefined => exactVersion
    ? version
    : readMetadata(cache, browser).aliases[alias];
  const expectedPath = (buildId: string): string => {
    if (typeof buildId !== "string" || !buildPattern.test(buildId)) {
      throw new Error(`Invalid ${browser} build ID: ${buildId}`);
    }
    return path.join(cache.installationDir(browser, platform, buildId),
      new DefaultProvider().getExecutablePath({ browser, platform, buildId }));
  };

  // Check if already installed
  const savedBuild = cachedBuild();
  if (savedBuild && (options?.pathOnly || ((!update || exactVersion) && !options?.installDeps))) {
    const executablePath = expectedPath(savedBuild);
    if (await isExecutable(executablePath)) return { executablePath, buildId: savedBuild };
  }
  if (options?.pathOnly) {
    throw new Error(`${browser} ${savedBuild ?? version} is not installed or not executable (use without --path-only to download)`);
  }

  await mkdir(cacheDir, { recursive: true });
  const release = await lockCache(cache.browserRoot(browser));
  try {
    const saved = cachedBuild();
    const buildId = saved && (!update || exactVersion)
      ? saved
      : await resolveBuildId(browser, platform, version);
    const executablePath = expectedPath(buildId);
    const existing = await isExecutable(executablePath);
    if (!existing || options?.installDeps) {
      // Puppeteer also reads this metadata during setup; reject redirection before installing.
      if (cache.computeExecutablePath({ browser, platform, buildId }) !== executablePath) {
        throw new Error(`Conflicting browser cache metadata for ${browser} ${buildId}`);
      }
      if (!existing) {
        const installationDir = cache.installationDir(browser, platform, buildId);
        try {
          await lstat(installationDir);
          await rm(installationDir, { recursive: true });
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        }
      }
      // Install (idempotent — skips download if already present)
      const result = await installInWorker([
        browser, buildId, cacheDir, options?.baseUrl ?? "",
        options?.quiet ? "1" : "0", options?.installDeps ? "1" : "0",
      ]);
      if (result !== executablePath || !(await isExecutable(executablePath))) {
        await rm(cache.installationDir(browser, platform, buildId), { recursive: true, force: true });
        throw new Error(`Installed ${browser} ${buildId} executable is missing or not executable`);
      }
    }
    if (!exactVersion) {
      const metadata = readMetadata(cache, browser);
      if (metadata.aliases[alias] !== buildId) {
        metadata.aliases[alias] = buildId;
        await writeMetadata(cache, browser, metadata);
      }
    }
    return { executablePath, buildId };
  } finally {
    await release();
  }
}
