/**
 * Rex add-on builds for Chord packages.
 *
 * A package with native code has:
 *
 *   Package.swift                 one `.dynamic` library product per add-on, depending on
 *                                 `.package(path: "node_modules/@improvelabs/rex/apple")`
 *   Sources/<Target>/**.swift     the module: a `@RexModule` class implementing its Spec
 *   rex/Cargo.toml                the Rust crate that declares the module (`#[rex::module]`), with
 *                                 `[package.metadata.rex] swift-dir` naming the Swift target
 *
 * The add-on's name is the part of the product name after its last `Native`, first letter
 * lowercased (`KeychordChordsMenuNativeMenu` is `menu`). With one add-on, the crate is `rex/`;
 * with several, each has its own `rex/<name>/`.
 *
 * Building an add-on:
 *
 *   1. `rex-codegen generate` writes the Swift Spec and types into the target's `generated/`, and
 *      the crate's `generated/rex.json`.
 *   2. `swift build` builds the product with Rex's prebuilt macros (`apple/bin/RexMacros`). The
 *      library links RexNodeAPI, so it is its own Node-API add-on.
 *   3. It is staged as `target/<triple>/<name>/<name>.node`, beside `libAXorcistRuntime.dylib`
 *      when the add-on uses it. AXorcistRuntime stays dynamic so that several add-ons in one Chord
 *      process register AXorcist's classes once; for the same reason product names must be
 *      unique across every package loaded together.
 *   4. `src/js/generated/<name>.ts` is the typed loader (Rex's `rex-node-types`): it imports
 *      `./<name>.node`, which `nativeAddonPlugin` resolves to the packaged file's path, and opens
 *      the add-on on the first `loadX()` call.
 *
 * Rex is resolved from the package, so each package picks its Rex version in its package.json.
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const MANIFEST_FILENAME = "Package.swift";
const ACCESSIBILITY_RUNTIME = "libAXorcistRuntime.dylib";
const REX_PACKAGE = "@improvelabs/rex";

export const NATIVE_TARGET_DIR = "target";
export const NATIVE_MODULE_EXTENSION = "node";
/** Where the typed loaders are written, relative to the package root. */
export const GENERATED_LOADER_DIR = "src/js/generated";

export type NativeOptions = {
  /** Rust-style target triples to build (default: the host triple). */
  triples?: string[];
  /** Release (default) or debug builds. */
  optimize?: boolean;
  /** Directory receiving built add-ons, relative to the package root (default "target"). */
  targetDir?: string;
  /** Scratch directory for SwiftPM build products (default "node_modules/.cache/chord/native"). */
  scratchDir?: string;
};

export type NativeTarget = {
  /** Swift product name, as declared in Package.swift. */
  module: string;
  /** Add-on filename stem and path below `target/<triple>/`, e.g. `menu`. */
  name: string;
};

/** Rust-style triple of the machine running the build. */
export function hostTriple(): string {
  if (process.platform === "darwin") {
    return os.arch() === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin";
  }
  if (process.platform === "win32") {
    return os.arch() === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
  }
  return os.arch() === "arm64" ? "aarch64-unknown-linux-gnu" : "x86_64-unknown-linux-gnu";
}

function isDir(value: string): boolean {
  return fs.existsSync(value) && fs.statSync(value).isDirectory();
}

export function manifestPath(root: string): string {
  return path.join(root, MANIFEST_FILENAME);
}

export function hasNativeManifest(root: string): boolean {
  return fs.existsSync(manifestPath(root));
}

/**
 * The inputs of a native build, used by pack/compile to decide whether to build and what to
 * watch: the manifest, the Swift sources and the Rust declarations.
 */
export function nativeSourceDirs(root: string): string[] {
  if (!hasNativeManifest(root)) return [];
  return [path.join(root, "Sources"), path.join(root, "rex"), manifestPath(root)].filter(
    (entry) => entry.endsWith(MANIFEST_FILENAME) || isDir(entry),
  );
}

type DumpedPackage = {
  name: string;
  products: { name: string; type: Record<string, unknown> }[];
};

/** Parse the package manifest with SwiftPM itself, so we never re-implement its semantics. */
function dumpPackage(root: string): DumpedPackage {
  let stdout: string;
  try {
    stdout = execFileSync("swift", ["package", "dump-package"], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error: any) {
    const detail = error?.stderr?.toString().trim() || error?.message || String(error);
    throw new Error(`[chord-native] could not read ${manifestPath(root)}:\n${detail}`);
  }
  return JSON.parse(stdout);
}

/** `.dynamic` library products are the add-ons; anything else in the manifest is support code. */
export function discoverNativeTargets(root: string): NativeTarget[] {
  if (!hasNativeManifest(root)) return [];
  const targets = dumpPackage(root)
    .products.filter((product) => {
      const library = (product.type as any)?.library;
      return Array.isArray(library) && library.includes("dynamic");
    })
    .map((product) => ({ module: product.name, name: addonName(product.name) }));

  if (targets.length === 0) {
    throw new Error(
      `[chord-native] ${manifestPath(root)} declares no dynamic library products; ` +
        `a Rex add-on is declared as .library(name: "…", type: .dynamic, targets: ["…"])`,
    );
  }
  assertUniqueAddonNames(root, targets);
  return targets.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Add-on filename stem for a Swift product. The product name is namespaced to stay globally
 * unique (see the file header); the add-on keeps the short trailing name, so
 * `KeychordChordsMenuNativeMenu` is written as `menu.node`.
 */
export function addonName(module: string): string {
  const match = /Native([A-Z][A-Za-z0-9]*)$/.exec(module);
  const stem = match ? match[1]! : module;
  return stem[0]!.toLowerCase() + stem.slice(1);
}

function assertUniqueAddonNames(root: string, targets: NativeTarget[]) {
  const seen = new Map<string, string>();
  for (const target of targets) {
    const existing = seen.get(target.name);
    if (existing) {
      throw new Error(
        `[chord-native] ${manifestPath(root)}: products ${existing} and ${target.module} both ` +
          `produce ${target.name}.${NATIVE_MODULE_EXTENSION}; give them distinct names`,
      );
    }
    seen.set(target.name, target.module);
  }
}

/** The Rust crate declaring an add-on's module: `rex/` for a lone add-on, else `rex/<name>/`. */
export function rexCrateDir(root: string, target: NativeTarget, targets: NativeTarget[]): string {
  const dir = targets.length === 1 ? path.join(root, "rex") : path.join(root, "rex", target.name);
  if (!fs.existsSync(path.join(dir, "Cargo.toml"))) {
    throw new Error(
      `[chord-native] ${target.module} has no Rust declaration: expected ${path.join(dir, "Cargo.toml")} ` +
        `with a #[rex::module] trait and [package.metadata.rex] swift-dir naming its Swift target`,
    );
  }
  return dir;
}

type RexInstall = {
  /** The installed @improvelabs/rex package directory. */
  dir: string;
  version: string;
};

/** The package's own @improvelabs/rex. */
export function resolveRex(root: string): RexInstall {
  let manifest: string;
  try {
    manifest = createRequire(path.join(root, "package.json")).resolve(`${REX_PACKAGE}/package.json`);
  } catch {
    throw new Error(
      `[chord-native] ${root} has native add-ons but no ${REX_PACKAGE}; add it to the package's dependencies`,
    );
  }
  const dir = path.dirname(manifest);
  return { dir, version: JSON.parse(fs.readFileSync(manifest, "utf8")).version };
}

/** Rex's prebuilt macro plugin, which every add-on's build loads. */
function rexMacros(rex: RexInstall): string {
  const plugin = path.join(rex.dir, "apple/bin/RexMacros");
  if (!fs.existsSync(plugin)) {
    throw new Error(`[chord-native] ${REX_PACKAGE} ${rex.version} has no prebuilt macros at ${plugin}`);
  }
  return plugin;
}

/** `$REX_CODEGEN`, or the prebuilt rex-codegen of Rex's platform package. */
function rexCodegen(rex: RexInstall): string {
  if (process.env.REX_CODEGEN) return process.env.REX_CODEGEN;
  const platformPackage = `${REX_PACKAGE}-${process.platform}-${process.arch}`;
  try {
    const manifest = createRequire(path.join(rex.dir, "package.json")).resolve(
      `${platformPackage}/package.json`,
    );
    const binary = path.join(path.dirname(manifest), "bin", "rex-codegen");
    if (fs.existsSync(binary)) return binary;
  } catch {}
  throw new Error(
    `[chord-native] no rex-codegen: install ${platformPackage} (an optional dependency of ${REX_PACKAGE}) or set REX_CODEGEN`,
  );
}

function run(command: string, args: string[], cwd: string): string {
  try {
    return execFileSync(command, args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["ignore", "pipe", "inherit"],
    });
  } catch (error: any) {
    throw new Error(
      `[chord-native] ${path.basename(command)} ${args.join(" ")} failed in ${cwd}` +
        (error?.status !== undefined ? ` (exit ${error.status})` : `: ${error?.message ?? error}`),
    );
  }
}

/**
 * Map a Rust-style triple to the Swift one SwiftPM expects. The macOS version is deliberately
 * omitted: the manifest's `platforms:` is the single source of truth for the deployment target.
 */
function swiftTargetTriple(triple: string): string {
  const [rawArch, vendor] = triple.split("-");
  if (vendor !== "apple") {
    throw new Error(
      `[chord-native] unsupported target triple ${triple} (only Apple triples are supported)`,
    );
  }
  const arch = rawArch === "aarch64" ? "arm64" : rawArch;
  if (arch !== "arm64" && arch !== "x86_64") {
    throw new Error(`[chord-native] unsupported architecture in ${triple}`);
  }
  return `${arch}-apple-macosx`;
}

/**
 * Replace `outDir`'s files by rename. A running Chord may have the old add-on mapped; renaming
 * keeps its inode, where copying over it could corrupt pages the process is executing.
 */
function stage(files: { from: string; name: string }[], outDir: string) {
  fs.mkdirSync(outDir, { recursive: true });
  const staging = fs.mkdtempSync(path.join(outDir, ".stage-"));
  try {
    for (const file of files) {
      fs.copyFileSync(file.from, path.join(staging, file.name));
      fs.chmodSync(path.join(staging, file.name), 0o755);
    }
    for (const entry of fs.readdirSync(outDir)) {
      const keep = entry.startsWith(".stage-") || files.some((file) => file.name === entry);
      if (!keep) fs.rmSync(path.join(outDir, entry), { recursive: true, force: true });
    }
    // The add-on last, so a reader never sees it without its runtime.
    const ordered = [...files].sort((a, b) => Number(a.name.endsWith(".node")) - Number(b.name.endsWith(".node")));
    for (const file of ordered) {
      fs.renameSync(path.join(staging, file.name), path.join(outDir, file.name));
    }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

const LOADER_DECLARATIONS = `// @generated by @keychord/config. A \`./<name>.node\` import is the add-on's file: its default export is the path
// of the packaged add-on, which a generated loader opens with Rex.
declare module "*.node" {
  const file: string;
  export default file;
}
`;

/** Write `src/js/generated/<name>.ts` from the crate's manifest with Rex's own typegen. */
async function writeLoader(root: string, rex: RexInstall, crateDir: string, name: string) {
  const manifestFile = path.join(crateDir, "generated/rex.json");
  const typegen = path.join(rex.dir, "src/typegen.js");
  const { generate } = (await import(pathToFileURL(typegen).href)) as {
    generate(options: {
      manifest: unknown;
      library: { path: string; base: "import" };
      source?: string;
      namedExports?: boolean;
    }): string;
  };
  const source = generate({
    manifest: JSON.parse(fs.readFileSync(manifestFile, "utf8")),
    library: { path: `./${name}.${NATIVE_MODULE_EXTENSION}`, base: "import" },
    source: path.relative(root, manifestFile),
    // Only the loadX() accessors: importing a handler opens nothing (tests load handlers with the
    // add-on mocked), and the add-on opens on its first call.
    namedExports: false,
  });
  const dir = path.join(root, GENERATED_LOADER_DIR);
  fs.mkdirSync(dir, { recursive: true });
  for (const [file, content] of [
    [`${name}.ts`, source],
    ["native.d.ts", LOADER_DECLARATIONS],
  ] as const) {
    const out = path.join(dir, file);
    if (!fs.existsSync(out) || fs.readFileSync(out, "utf8") !== content) fs.writeFileSync(out, content);
  }
}

export type BuildNativeResult = {
  target: string;
  triple: string;
  module: string;
  outputDir: string;
}[];

export type BuildNativeContext = {
  packageName?: string;
  /** Retained so callers can pass their config context; vendoring happens during `vp pack`. */
  vendor?: string[];
};

/**
 * Build every dynamic library product declared in the package manifest, for every requested
 * target triple, and regenerate its Spec and typed loader.
 *
 * This always builds. Deciding *whether* a build is necessary is the caller's concern; SwiftPM
 * rebuilds incrementally in `scratchDir`.
 */
export async function buildNative(
  root: string,
  options: NativeOptions = {},
  _context: BuildNativeContext = {},
): Promise<BuildNativeResult> {
  if (!hasNativeManifest(root)) return [];

  const targets = discoverNativeTargets(root);
  const rex = resolveRex(root);
  const macros = rexMacros(rex);
  const codegen = rexCodegen(rex);
  const targetDir = options.targetDir ?? NATIVE_TARGET_DIR;
  const triples = options.triples?.length ? options.triples : [hostTriple()];
  const configuration = options.optimize === false ? "debug" : "release";
  const scratchDir = path.resolve(root, options.scratchDir ?? "node_modules/.cache/chord/native");
  const results: BuildNativeResult = [];

  for (const target of targets) {
    const crateDir = rexCrateDir(root, target, targets);
    console.log(`[chord-native] generating ${target.module}'s Spec from ${path.relative(root, crateDir)}`);
    run(codegen, ["generate", "--manifest-path", path.join(crateDir, "Cargo.toml")], crateDir);
    await writeLoader(root, rex, crateDir, target.name);
  }

  for (const triple of triples) {
    const swiftArgs = [
      "build",
      "--configuration",
      configuration,
      "--triple",
      swiftTargetTriple(triple),
      "--scratch-path",
      path.join(scratchDir, triple),
      "-Xswiftc",
      "-load-plugin-executable",
      "-Xswiftc",
      `${macros}#RexMacros`,
    ];
    for (const target of targets) {
      console.log(`[chord-native] building ${target.module} as ${target.name} for ${triple}`);
      run("swift", [...swiftArgs, "--product", target.module], root);
      const binDir = run("swift", [...swiftArgs, "--show-bin-path"], root).trim();
      const library = path.join(binDir, `lib${target.module}.dylib`);
      if (!fs.existsSync(library)) {
        throw new Error(`[chord-native] swift build produced no ${library}`);
      }
      const files = [{ from: library, name: `${target.name}.${NATIVE_MODULE_EXTENSION}` }];
      const accessibility = path.join(binDir, ACCESSIBILITY_RUNTIME);
      if (linksLibrary(library, ACCESSIBILITY_RUNTIME)) {
        files.push({ from: accessibility, name: ACCESSIBILITY_RUNTIME });
      }
      const outDir = path.join(root, targetDir, triple, target.name);
      stage(files, outDir);
      results.push({ target: target.name, triple, module: target.module, outputDir: outDir });
    }
  }

  console.log(
    `[chord-native] built ${results.length} add-on(s) -> ${targetDir}/{${triples.join(",")}}/`,
  );
  return results;
}

/** Whether the library loads `name` (otool's list of its dynamic libraries). */
function linksLibrary(library: string, name: string): boolean {
  return run("otool", ["-L", library], path.dirname(library))
    .split("\n")
    .some((line) => line.trim().startsWith(`@rpath/${name}`));
}
