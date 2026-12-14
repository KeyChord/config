import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "bun:test";
import { build } from "vite-plus/pack";
import { nativeAddonPlugin } from "../native-plugin.ts";

const ARM = "aarch64-apple-darwin";
const INTEL = "x86_64-apple-darwin";
const roots: string[] = [];
const execute = promisify(execFile);

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(triples = [ARM], names = ["tray"], targetDir = "target") {
  // Real path: the bundle reports files under /private/var, not the /var link.
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "keychord-native-plugin-")));
  roots.push(root);
  await mkdir(path.join(root, "src/js"), { recursive: true });
  await writeFile(path.join(root, "package.json"), '{"name":"native-plugin-test","type":"module"}');
  for (const triple of triples) {
    for (const name of names) {
      const directory = path.join(root, targetDir, triple, name);
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, `${name}.node`), `${triple} ${name} addon`);
    }
  }
  await writeFile(
    path.join(root, "src/js/handler.ts"),
    `${names.map((name) => `import ${name}File from "./${name}.node";`).join("\n")}
${names.map((name) => `export function ${name}(): string { return ${name}File; }`).join("\n")}
`,
  );
  return { root, triples, targetDir };
}

async function bundle(options: Awaited<ReturnType<typeof fixture>>) {
  await build({
    config: false,
    cwd: options.root,
    entry: "src/js/handler.ts",
    outDir: "js",
    fixedExtension: false,
    plugins: [nativeAddonPlugin(options)],
    logLevel: "silent",
  });
  return readFile(path.join(options.root, "js/handler.js"), "utf8");
}

async function addonFile(root: string, triple: string, name = "tray") {
  const directory = path.join(root, "js/native", triple, name);
  const file = (await readdir(directory)).find((file) => file.endsWith(".node"));
  expect(file).toBeDefined();
  return path.join(directory, file!);
}

test("resolves a .node import to the packaged add-on's path without loading it", async () => {
  const options = await fixture();
  const code = await bundle(options);
  const binary = await addonFile(options.root, ARM);
  expect(await readFile(binary, "utf8")).toBe(`${ARM} tray addon`);
  expect(code).not.toContain(path.join(options.root, "target"));
  expect(code).not.toContain("ROLLUP_FILE_URL");
  expect(code).toContain("import.meta.url");
  expect(code).not.toMatch(/import\s+.*from\s+["'][^"']+\.node["']/);
  // The import is a path: nothing dlopens the deliberately fake binary.
  const script = path.join(options.root, "path-check.mjs");
  // The fixture only has an Apple silicon add-on, so present that platform on any test host.
  await writeFile(
    script,
    'Object.defineProperty(process, "platform", { value: "darwin" });\nObject.defineProperty(process, "arch", { value: "arm64" });\nconst { tray } = await import("./js/handler.js");\nconsole.log(tray());',
  );
  expect((await execute(process.execPath, [script])).stdout.trim()).toBe(binary);
});

test("ships the shared accessibility runtime beside the addon for dynamic loading", async () => {
  const options = await fixture();
  await writeFile(
    path.join(options.root, "target", ARM, "tray/libAXorcistRuntime.dylib"),
    "shared accessibility runtime",
  );
  await bundle(options);
  const binary = await addonFile(options.root, ARM);
  expect(await readFile(path.join(path.dirname(binary), "libAXorcistRuntime.dylib"), "utf8")).toBe(
    "shared accessibility runtime",
  );
});

test("keeps architectures and add-ons separate and selects at runtime", async () => {
  const options = await fixture([ARM, INTEL], ["tray", "menu"]);
  const code = await bundle(options);
  expect(code).toContain('"darwin-arm64"');
  expect(code).toContain('"darwin-x64"');
  for (const triple of options.triples) {
    for (const name of ["tray", "menu"]) {
      const binary = await addonFile(options.root, triple, name);
      expect(await readFile(binary, "utf8")).toBe(`${triple} ${name} addon`);
    }
  }
  const script = path.join(options.root, "intel-check.mjs");
  await writeFile(
    script,
    'Object.defineProperty(process, "platform", { value: "darwin" });\nObject.defineProperty(process, "arch", { value: "x64" });\nconst { tray } = await import("./js/handler.js");\nconsole.log(tray());',
  );
  expect((await execute(process.execPath, [script])).stdout.trim()).toBe(
    await addonFile(options.root, INTEL),
  );
});

test("reports an unsupported runtime target without attempting to load another architecture", async () => {
  const options = await fixture();
  await bundle(options);
  const script = path.join(options.root, "unsupported-check.mjs");
  await writeFile(
    script,
    'Object.defineProperty(process, "platform", { value: "freebsd" });\nawait import("./js/handler.js");',
  );
  await expect(execute(process.execPath, [script])).rejects.toThrow(
    "[chord-native] tray has no add-on for freebsd-",
  );
});

test("fails the build when the add-on is missing", async () => {
  const options = await fixture();
  await rm(path.join(options.root, "target", ARM, "tray", "tray.node"));
  await expect(bundle(options)).rejects.toThrow("tray.node");
});

test("supports a custom target directory and changes the filename when the addon changes", async () => {
  const options = await fixture([ARM], ["tray"], "prebuilt");
  await bundle(options);
  const first = await addonFile(options.root, ARM);
  await writeFile(path.join(options.root, "prebuilt", ARM, "tray/tray.node"), "updated addon");
  await bundle(options);
  const second = await addonFile(options.root, ARM);
  expect(second).not.toBe(first);
  expect(await readFile(second, "utf8")).toBe("updated addon");
});

test("does not shadow an actual source-side native file", async () => {
  const options = await fixture();
  await writeFile(path.join(options.root, "src/js/tray.node"), "existing local addon");
  await bundle(options);
  const assets = await readdir(path.join(options.root, "js/assets"));
  expect(await readFile(path.join(options.root, "js/assets", assets[0]), "utf8")).toBe(
    "existing local addon",
  );
  await expect(readdir(path.join(options.root, "js/native"))).rejects.toThrow();
});

test("config() enables native resolution automatically and forwards compile target overrides", async () => {
  const options = await fixture([ARM, INTEL]);
  await writeFile(path.join(options.root, "Package.swift"), "// prebuilt test package");
  const configSource = fileURLToPath(new URL("../default.ts", import.meta.url));
  await writeFile(
    path.join(options.root, "vite.config.ts"),
    `import { config } from ${JSON.stringify(configSource)};\nexport default config();`,
  );
  await execute("vp", ["pack"], {
    cwd: options.root,
    env: {
      ...process.env,
      CHORD_SKIP_NATIVE: "1",
      CHORD_NATIVE_TRIPLES: JSON.stringify([ARM, INTEL]),
    },
  });
  for (const triple of options.triples) expect(await addonFile(options.root, triple)).toBeDefined();
});
