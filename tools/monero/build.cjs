// Run after npm ci --ignore-scripts in the dedicated build directory.
const fs = require("node:fs");
const path = require("node:path");
const out = __dirname;
const runtime = path.resolve(out, "../../extension/browser-xmr");
const esbuild = require(path.join(out, "node_modules/esbuild"));
fs.mkdirSync(runtime,{recursive:true});
const shim = path.join(out,"shim.mjs");
fs.writeFileSync(shim,'export {Buffer} from "buffer"; export {default as process} from "process/browser";');
esbuild.build({
  absWorkingDir:out,
  stdin:{contents:'import pkg from "monero-ts"; export default pkg;',resolveDir:out},
  bundle:true, format:"esm", platform:"browser", target:"es2022",
  outfile:path.join(runtime,"monero.mjs"), inject:[shim], alias:{path:"path-browserify"},
  define:{global:"globalThis"}, minify:true, legalComments:"inline",metafile:true,
  drop:["console"],
  plugins:[{name:"browser-only",setup(build){
    // Browser workers always provide bind and globalThis. Exclude legacy
    // dynamic code paths and DOM helpers from the bundled dependencies.
    build.onLoad({filter:/[\\/]function-bind[\\/]index\.js$/},()=>({
      contents:"module.exports=Function.prototype.bind;"
    }));
    build.onLoad({filter:/[\\/](async[\\/]dist[\\/]async|lodash[\\/]_root|get-intrinsic[\\/]index|common[\\/]GenUtils)\.js$/},({path:file})=>{
      const code=fs.readFileSync(file,"utf8")
        .replace("Function('return this')()","globalThis")
        .replace(/^\s*'%eval%': eval,.*$/m,"")
        .replace(/^  static (?:newWindow|getDownloadableA)\(.*?\n  \}/gms,"");
      return {contents:code};
    });
    // Emscripten's free callbacks assume sloppy-mode 'this' is the global.
    // ES modules run in strict mode. Bind only these three imports explicitly.
    build.onLoad({filter:/[\\/]monero-ts[\\/]dist[\\/]monero\.js$/},({path:file})=>{
      const code=fs.readFileSync(file,"utf8");
      const glue=code.replace(/\bthis\.(HttpClient|LibraryUtils|GenUtils)\b/g,"globalThis.$1");
      if(code===glue)throw Error("Unexpected Emscripten binding");
      return {contents:glue};
    });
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
