import { parentPort } from "node:worker_threads";

import { Browser, install } from "@puppeteer/browsers";

const [browser, buildId, cacheDir, baseUrl, quiet, installDeps] = process.argv.slice(2);
if (!parentPort || (browser !== Browser.CHROME && browser !== Browser.CHROMIUM) ||
    !buildId || !cacheDir) {
  throw new Error("Invalid internal browser installer arguments");
}

const result = await install({
  browser,
  buildId,
  cacheDir,
  unpack: true,
  installDeps: installDeps === "1",
  ...(quiet !== "1" && { downloadProgressCallback: "default" as const }),
  ...(baseUrl && { baseUrl }),
});
parentPort.postMessage(result.executablePath);
