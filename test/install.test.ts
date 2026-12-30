import { expect, test, vi } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PluginManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/manager";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import * as paths from "@oh-my-pi/pi-utils";

test("native local installer links the package and native loader loads its declared extension", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "cn-helper-install-"));
  const plugins = path.join(root, "plugins");
  const modules = path.join(plugins, "node_modules");
  const project = path.resolve(import.meta.dir, "..");
  vi.spyOn(paths, "getPluginsDir").mockReturnValue(plugins);
  vi.spyOn(paths, "getPluginsNodeModules").mockReturnValue(modules);
  vi.spyOn(paths, "getPluginsPackageJson").mockReturnValue(path.join(plugins, "package.json"));
  vi.spyOn(paths, "getPluginsLockfile").mockReturnValue(path.join(root, "plugins.lock.json"));
  vi.spyOn(paths, "getProjectDir").mockReturnValue(root);
  vi.spyOn(paths, "getProjectPluginOverridesPath").mockReturnValue(path.join(root, "plugin-overrides.json"));
  try {
    const installed = await new PluginManager(root).link(project);
    expect(installed).toMatchObject({ name: "cn-llm-helper", enabled: true, manifest: { extensions: ["./src/index.ts"] } });
    const linked = path.join(modules, "cn-llm-helper");
    expect(await realpath(linked)).toBe(await realpath(project));
    const loaded = await loadExtensions([path.join(linked, "src/index.ts")], root);
    expect(loaded.errors).toEqual([]);
    expect(loaded.extensions.map(extension => extension.path)).toEqual([path.join(linked, "src/index.ts")]);
  } finally {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  }
});
