// Run after npm ci --ignore-scripts in the dedicated build directory.
const fs = require("node:fs");
const path = require("node:path");
const out = __dirname;
const runtime = path.resolve(out, "../../extension/browser-xmr");
const esbuild = require(path.join(out, "node_modules/esbuild"));
fs.mkdirSync(runtime,{recursive:true});
const shim = path.join(out,"shim.mjs");
fs.writeFileSync(shim,'export {Buffer} from "buffer"; export {default as process} from "process/browser";');
// Keep the published CommonJS runtime in a classic script. Emscripten
// callbacks rely on the worker global as their non-strict receiver.
esbuild.build({
  absWorkingDir:out,
  stdin:{contents:'module.exports = require("monero-ts");',resolveDir:out},
  bundle:true, format:"iife", globalName:"PaperclipMonero", platform:"browser", target:"es2022",
  outfile:path.join(runtime,"monero.js"), inject:[shim], alias:{path:"path-browserify"},
  define:{global:"globalThis"}, minify:true, legalComments:"inline",metafile:true,
  drop:["console"],
  plugins:[{name:"browser-only",setup(build){
    build.onResolve({filter:/^(fs|child_process|web-worker|https?|socks-proxy-agent|crypto|net|tls|os)$/},
      ({path})=>({path,namespace:"disabled"}));
    build.onLoad({filter:/.*/,namespace:"disabled"},()=>({contents:"module.exports = {};"}));
  }}]
}).then(({metafile})=>{
  const notices=[];
  const packages=new Set(Object.keys(metafile.inputs).map(file=>file.match(/^node_modules\/((?:@[^/]+\/)?[^/]+)/)?.[1]).filter(Boolean));
  for(const pkg of [...packages].sort()){
    const dir=path.join(out,"node_modules",pkg);
    const license=fs.readdirSync(dir).find(f=>/^licen[cs]e(?:\.(md|txt))?$/i.test(f));
    const meta=JSON.parse(fs.readFileSync(path.join(dir,"package.json")));
    notices.push(pkg+" "+meta.version+" ("+meta.license+")\n"+(license?fs.readFileSync(path.join(dir,license),"utf8"):""));
  }
  fs.writeFileSync(path.join(runtime,"MONERO-TS-LICENSE.txt"),notices.join("\n\n"));
}).catch(error=>{console.error(error); process.exitCode=1});
