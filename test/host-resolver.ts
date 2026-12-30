import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { builtinModules } from "node:module";

// Runtime Bun plugins need onLoad rewriting to resolve dependencies outside this project without modifying the host checkout.
export const hostRoot = path.resolve(process.env.OMP_TEST_HOST ?? path.join(import.meta.dir, "../../oh-my-pi"));
const projectRoot = path.resolve(import.meta.dir, "..");
const folders: Record<string, string> = {
  "pi-ai": "ai", "pi-agent-core": "agent", "pi-coding-agent": "coding-agent",
  "pi-catalog": "catalog", "pi-utils": "utils", "pi-tui": "tui", "pi-wire": "wire",
  "pi-mnemopi": "mnemopi", "omptype": "omptype", "snapcompact": "snapcompact", "omp-stats": "stats",
};
const resolved = new Map<string, string>();

function resolveImport(specifier: string): string {
  const cached = resolved.get(specifier);
  if (cached) return cached;
  const [, name, ...parts] = specifier.split("/");
  const folder = specifier.startsWith("@oh-my-pi/") ? folders[name!] : undefined;
  let file: string;
  if (folder) {
    const root = path.join(hostRoot, "packages", folder);
    const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
    const key = parts.length ? `./${parts.join("/")}` : ".";
    let target = manifest.exports?.[key];
    if (!target) {
      for (const [pattern, value] of Object.entries(manifest.exports ?? {}).sort(([a], [b]) => b.length - a.length)) {
        if (!pattern.includes("*")) continue;
        const [start, end] = pattern.split("*");
        if (!key.startsWith(start!) || !key.endsWith(end!)) continue;
        const capture = key.slice(start!.length, end!.length ? -end!.length : undefined);
        const entry = typeof value === "string" ? value
          : value && typeof value === "object" && "import" in value ? value.import : undefined;
        if (typeof entry !== "string") throw new Error(`No runtime export for ${specifier}`);
        target = entry.replaceAll("*", capture);
        break;
      }
    }
    const entry = typeof target === "string" ? target : target?.import;
    if (!entry) throw new Error(`No source export for ${specifier}`);
    file = path.resolve(root, entry);
    if (!existsSync(file)) throw new Error(`Missing supplied host export ${file}`);
  } else {
    try { file = Bun.resolveSync(specifier, projectRoot); }
    catch {
      // Guarded dynamic imports of optional host modules must fail at their original call site.
      return specifier;
    }
  }
  const url = pathToFileURL(file).href;
  resolved.set(specifier, url);
  return url;
}

Bun.plugin({
  name: "read-only-omp-test-host",
  setup(build) {
    const roots = [hostRoot, projectRoot].map(root => root.replaceAll("\\", "/").split("/")
      .map(part => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[/\\\\]"));
    build.onLoad({ filter: new RegExp(`^(?:${roots.join("|")})[/\\\\](?!node_modules[/\\\\]).*\\.tsx?$`, "i") }, args => {
      const normalized = args.path.replaceAll("\\", "/");
      const hostSource = normalized.startsWith(hostRoot.replaceAll("\\", "/") + "/");
      const projectSource = normalized.startsWith(projectRoot.replaceAll("\\", "/") + "/") && !normalized.includes("/node_modules/");
      const source = readFileSync(args.path, "utf8");
      const loader = args.path.endsWith(".tsx") ? "tsx" : args.path.endsWith(".ts") ? "ts" : "js";
      if (!hostSource && !projectSource) return { contents: source, loader };
      const jsxRoot = pathToFileURL(path.join(hostRoot, "packages/tui/src")).href;
      let contents = source.replace(/(@jsxImportSource\s+)@oh-my-pi\/pi-tui\b/g, `$1${jsxRoot}`);
      for (const { path: specifier } of new Bun.Transpiler({ loader }).scanImports(source.replace(/^#![^\r\n]*/, ""))) {
        if (specifier.startsWith(".")) {
          if (hostSource && specifier.endsWith(".generated.json") && !existsSync(path.resolve(path.dirname(args.path), specifier))) {
            const relative = path.relative(path.join(hostRoot, "packages/coding-agent"), path.resolve(path.dirname(args.path), specifier));
            const installed = path.join(projectRoot, "node_modules/@oh-my-pi/pi-coding-agent", relative);
            if (!existsSync(installed)) throw new Error(`Missing generated host asset ${specifier}`);
            contents = contents.replaceAll(JSON.stringify(specifier), JSON.stringify(pathToFileURL(installed).href));
          }
          continue;
        }
        if (specifier.includes(":") || specifier === "bun" || builtinModules.includes(specifier)) continue;
        if (!specifier.startsWith("@oh-my-pi/") && !hostSource) continue;
        contents = contents.replaceAll(JSON.stringify(specifier), JSON.stringify(resolveImport(specifier)));
      }
      return { contents, loader };
    });
  },
});
