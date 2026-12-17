// Use the same pinned esbuild as the Monero worker.
const {buildSync} = require("./monero/node_modules/esbuild");
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(__dirname, "../extension");
for (const [entry, file] of [
  ["operator-watch.mjs", "watch.js"],
  ["browser-core/runtime.mjs", "runtime.js"],
]) {
  const result = buildSync({
    absWorkingDir: root,
    entryPoints: [entry],
    bundle: true,
    platform: "browser",
    format: "iife",
    target: ["chrome120", "firefox140"],
    legalComments: "inline",
    write: false,
  });
  const code = result.outputFiles[0].text.replace(/[ \t]+$/gm, "");
  fs.writeFileSync(path.join(root, file), code);
}
