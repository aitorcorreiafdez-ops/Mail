import { mkdir, readFile, writeFile, copyFile, cp } from "node:fs/promises";

import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const assets = {};
for (const [pathname, filename, type] of [
  ["/", "index.html", "text/html; charset=utf-8"],
  ["/app.js", "app.js", "text/javascript; charset=utf-8"],
  ["/gmail-direct.js", "gmail-direct.js", "text/javascript; charset=utf-8"],
  ["/mailbox.js", "mailbox.js", "text/javascript; charset=utf-8"],
  ["/icons.svg", "icons.svg", "image/svg+xml"],
  ["/app-icon.svg", "app-icon.svg", "image/svg+xml"],
  ["/select-chevron.svg", "select-chevron.svg", "image/svg+xml"],
  ["/styles.css", "styles.css", "text/css; charset=utf-8"],
  ["/manifest.webmanifest", "manifest.webmanifest", "application/manifest+json"],
  ["/sw.js", "sw.js", "text/javascript; charset=utf-8"],
  ["/phase-three.js", "phase-three.js", "text/javascript; charset=utf-8"],
  ["/site-push.js", "site-push.js", "text/javascript; charset=utf-8"],
]) {
  assets[pathname] = { type, body: await readFile(new URL("web/" + filename, root), "utf8") };
}
for (const size of [192, 512]) {
  const filename = "icon-" + size + ".png";
  assets["/" + filename] = { type: "image/png", body: (await readFile(new URL("web/" + filename, root))).toString("base64"), binary: true };
}
const modules = ["handler.mjs", "gmail-oauth.mjs","gmail-direct.mjs","gmail-direct-mime.mjs","gmail-direct-sync.mjs", "gmail-priority.mjs", "sender-rules.mjs", "mailbox-sync.mjs","work-pilot.mjs", "phase-three.mjs", "site-push.mjs", "mailbox.mjs", "mailbox-body.mjs","push-preferences.mjs"];
const code = (await Promise.all(modules.map(filename =>
  readFile(new URL(filename, import.meta.url), "utf8")))).join("\n");
await mkdir(new URL("dist/server/", root), { recursive: true });
await mkdir(new URL("dist/.openai/", root), { recursive: true });
const bundled = await build({
  stdin: { contents: 'import { buildPushPayload } from "@block65/webcrypto-web-push";\n' +
    'import { parse as mailboxParseHtml } from "parse5";\n' +
    'import { classifyMailboxMessage } from "./worker/classifier.mjs";\n' + code +
    "\nexport default createWorker(" + JSON.stringify(assets) + ");\n",
    resolveDir: fileURLToPath(root), sourcefile: "sites-worker.mjs" },
  bundle: true, write: false, platform: "browser", format: "esm",
});
await writeFile(new URL("dist/server/index.js", root), bundled.outputFiles[0].contents);
await copyFile(new URL(".openai/hosting.json", root), new URL("dist/.openai/hosting.json", root));
await cp(new URL("drizzle/", root), new URL("dist/.openai/drizzle/", root), { recursive: true });
