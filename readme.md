# @keychord/config

> [!NOTE]
> This document is largely AI-written, so parts of it may not be fully accurate. It will be replaced with a hand-written version when I get the time.

The build config for [Chord](https://github.com/KeyChord/Chord) packages. A chord package's
`vite.config.ts` exports `config()`, and `vp pack` ([Vite+](https://viteplus.dev)) then builds
what Chord loads from the package:

- every `src/js/<name>.ts` handler into a self-contained `js/<name>.js`. All imports are bundled
  in except `chord`, `bun:*`, `node:*` and vendored packages.
- `package.json` into `js/package.json.js`, with the parsed `chords/` tree added
- copies of vendored chord packages under `js/`, `chords/` and `target/`
- Rex add-ons from the package's root `Package.swift` and `rex/` crates, if it has them

The chord packages in [KeyChord/chords](https://github.com/KeyChord/chords) are built with it.

## Install

```sh
bun add -d @keychord/config vite-plus
```

`vite-plus` provides the `vp` CLI, which you can run with `bunx vp`. You can also install Vite+
globally with `curl -fsSL https://vite.plus | bash`.

## Usage

```ts
import { config } from "@keychord/config";

export default config();
```

Put each handler in `src/js/<name>.ts` (top-level `.ts` files only) and run `vp pack`, or
`vp pack --watch` to rebuild on changes. Chord loads the built `js/` folder, not `src/`, so commit
`js/` with the package.

The config only builds packages. Chord runs handlers under Bun, so test them with `bun test`.
Packages in KeyChord/chords use that repository's `@keychord/chordtest` preload (configured in
their `bunfig.toml`), which provides the mockable `chord` module and package-bound
`import.meta.chord` helpers. `@keychord/chordtest` is a private workspace package and isn't
published to npm. Production bundles keep the real host API.

Pass options when the package needs additional build settings:

```ts
export default config({
  dts: false, // set to true to generate `.d.ts` files in js/
  vendor: [
    // an array of chord packages used in this package
  ],
  plugins: [
    // extra Vite plugins
  ],
  // native: { ... }, see "Native add-ons" below
});
```

Vendored packages are copied from `node_modules`, so install them first. The official chord
packages aren't published to npm; install them from GitHub instead, for example
`bun add -d github:KeyChord/chords-menu`.

## `js/package.json.js`

`vp pack` bundles the package's `package.json` into `js/package.json.js` with an added `chords`
property: the `chords/` directory as nested objects, one per folder, with each `.toml` file parsed
under its filename. It is exported both on the default export and as a named `chords` export:

```ts
import pkg, { chords } from "@keychord/chords-chromium/js/package.json.js";

chords.com.google.Chrome["macos.toml"].name; // "Google Chrome"
chords["base.toml"].chords; // the shared shortcut table
```

Leaves keep their `.toml` filename, so a key path matches the `file` paths used by `import`, and a
file never collides with a sibling folder. Vendored packages appear where `vendor` copies them
(`chords["@keychord"]["chords-menu"].chords["macos.toml"]`), read from `node_modules` because the
copy runs after bundling. The source `package.json` is never modified. Invalid TOML fails the build.

Symbol-prefixed global chords and their hints must be defined in each package's root
`chords/macos.toml`, alongside any handlers they use. Builds fail with the chord key and source
file when a global binding appears elsewhere, including in shared or nested application files.
Vendored packages keep their own root `chords/macos.toml`. The one exception is hints in
`@keychord/chords-chord`'s `chords/com/leonsilicon/chord/macos.toml`, which Chord always loads.

`packageChordsPlugin({ root, vendor })` is exported for custom builds.

## Compiling a package

`vpr compile` (i.e. `vp run compile`) builds every distributable folder of a chord package in one step:

- `js/` — portable JavaScript artifacts, via `vp pack`
- `target/<triple>/…/` — native handler modules, via `buildNative`

```sh
vpr compile                      # build js/ and native artifacts for the host triple
vpr compile --triple aarch64-apple-darwin --triple x86_64-apple-darwin   # cross-build
vpr compile --skip-js            # native only
vpr compile --skip-native        # js only
vpr -r compile                   # every package in the workspace
```

The task reads the same `native`/`vendor` options as `vp pack` from the package's `vite.config.ts`, so the two never drift. Swift dependencies and language settings come from the package's `Package.swift`, and SwiftPM handles incremental rebuilds in place.

## Native add-ons

A package builds native add-ons when it has a SwiftPM manifest at its root. Each add-on is a
[Rex](https://github.com/ImproveLabs/Rex) module: a Rust crate declares its members, rex-codegen
writes the Swift protocol (the Spec) the module implements, and Rex's macros make the library its
own Node-API add-on, which Bun loads in Chord's worker. `Package.swift` is the single source of
truth for everything SwiftPM understands -- dependencies, platform, language mode, compiler and
linker settings -- so the package can be opened in Xcode and indexed by SourceKit-LSP.

```text
rex/Cargo.toml, rex/src/rex.rs           the module's declaration (#[rex::module])
Sources/KeychordChordsMenuNativeMenu/    the Swift target: menu.swift, generated/MenuSpec.swift
  -> target/aarch64-apple-darwin/menu/{menu.node,libAXorcistRuntime.dylib}
  -> src/js/generated/menu.ts            the typed loader
```

Every `.dynamic` library product becomes one add-on. The add-on filename is the part of the
product name after its last `Native`, with the first letter lowercased (a product name without
`Native<Name>` is used whole), so the long, globally unique Swift module name
`KeychordChordsMenuNativeMenu` is written as `menu.node`. Module names must stay unique across
every chord package loaded into one Chord process: two products sharing a module name would
register duplicate Swift/Objective-C classes.

`buildNative` builds each add-on in four steps:

1. `rex-codegen generate` on the add-on's crate: `rex/` when the package has one add-on,
   `rex/<name>/` when it has several. The crate's `[package.metadata.rex] swift-dir` names the
   Swift target, and the Spec and types land in its `generated/` folder. Generated files are
   committed.
2. `swift build` of the product, loading Rex's prebuilt macros
   (`node_modules/@improvelabs/rex/apple/bin/RexMacros`), so nothing builds swift-syntax.
3. The library is staged as `target/<triple>/<name>/<name>.node`, with `libAXorcistRuntime.dylib`
   beside it when it links AXorcistRuntime. Files are replaced by rename, so a running Chord that
   has the old add-on mapped keeps its pages.
4. `src/js/generated/<name>.ts`, the typed loader, from the crate's `generated/rex.json` with Rex's
   typegen, and `src/js/generated/native.d.ts` for its `./<name>.node` import.

Rex comes from the package's own `@improvelabs/rex` dependency, and rex-codegen from its prebuilt
platform package (`$REX_CODEGEN` overrides it). The crate takes Rex's crates from the same install:

```toml
# rex/Cargo.toml
[package]
name = "chords-menu-rex"
version = "0.0.0"
edition = "2021"
publish = false

[dependencies]
rex = { path = "../node_modules/@improvelabs/rex/crates/rex" }

[package.metadata.rex]
swift-dir = "../Sources/KeychordChordsMenuNativeMenu"

[workspace]
```

```rust
// rex/src/rex.rs (rex/src/lib.rs is `mod rex; pub use rex::*;`)
#[rex::module(swift = "MenuModule")]
pub trait Menu {
    #[rex(main_actor)]
    async fn run_menu_action(&self, process_name: Option<&str>, action: &str, value: &str);
}
```

```swift
// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "ChordsMenu",
    platforms: [.macOS("15.0")],
    products: [
        .library(name: "KeychordChordsMenuNativeMenu", type: .dynamic,
                 targets: ["KeychordChordsMenuNativeMenu"]),
    ],
    dependencies: [
        .package(path: "node_modules/@improvelabs/rex/apple"),
        .package(path: "node_modules/@keychord/config"),
    ],
    targets: [
        .target(
            name: "KeychordChordsMenuNativeMenu",
            dependencies: [
                .product(name: "RexCore", package: "apple"),
                .product(name: "RexNodeAPI", package: "apple"),
                .product(name: "AXorcistRuntime", package: "config"),
            ],
            swiftSettings: [.define("REX_NODE")]
        ),
    ],
    swiftLanguageModes: [.v6]
)
```

```swift
import RexCore
#if REX_NODE
import RexNodeAPI
#endif

@RexModule
public final class MenuModule: MenuSpec {
    @MainActor public func runMenuAction(processName: String?, action: String, value: String) async throws {
        // …
    }
}
```

Handlers call the module through the generated loader, which opens the add-on on first use:

```ts
import { loadMenu } from "./generated/menu.ts";

await loadMenu().runMenuAction(null, "BY_PATH", '["File","New"]');
```

### Shared Swift libraries

This repository is also a Swift package. Its root `Package.swift` publishes the Swift code that
chord packages share, so they depend on the installed npm package:
`.package(path: "node_modules/@keychord/config")`, whose identity is `config`.

- `AXorcistRuntime` re-exports AXorcist. It is a dynamic library that includes AXorcist and
  swift-log, so loading several add-ons registers their classes only once. AXorcist requires
  macOS 14+ and Swift 6.2+.

Every add-on loaded into one Chord process, including vendored ones, must use the same release:
dyld loads one `libAXorcistRuntime.dylib` for all of them, so bump packages together.

`config()` automatically installs its native-addon plugin in each handler's `pack.plugins`.
The loader's `./menu.node` import resolves to the path of `target/<triple>/menu/menu.node`, which
the plugin emits under `js/native/<triple>/menu/` with a content hash in its filename, beside the
dynamic libraries in the same directory. Real relative files keep their normal resolution.
Published chord packages do not need Rex's Swift sources: the bundle carries Rex's runtime and the
built add-on.

Requires a Swift toolchain (`swift --version`) and currently builds Apple triples. Build state is
kept in `node_modules/.cache/chord/native/`, covered by the usual `node_modules/` ignore;
`target/` is distributable output and is meant to be committed like `js/`.

Sharing Swift code between add-ons in one package is a plain internal target that each product's
target depends on -- SwiftPM handles it, with no build-tool convention involved.

`native` options carry only build orchestration, since everything else lives in the manifest:

```ts
import { config } from "@keychord/config";

export default config({
  vendor: ["@keychord/chords-menu"],
  native: {
    triples: ["aarch64-apple-darwin", "x86_64-apple-darwin"],
    optimize: true, // false for a debug build
  },
});
```

The plugin packages every configured `native.triples` target and selects the matching platform
and architecture at runtime. The default is the build machine's triple. Missing addons or runtime
libraries fail the build; an unsupported runtime architecture reports which addon is unavailable.
`compile --triple` overrides also apply to the JavaScript package.

Vendoring copies a dependency's `js/`, `chords/`, and `target/` trees. Plugin-built handlers keep
their addons inside `js/`, so the copied JavaScript remains usable after relocation. Existing
handlers using `import.meta.chord.resolveNative` still resolve through the vendored `target/` tree.

`buildNative(root, options)`, `discoverNativeTargets(root)`, `addonName(module)`, `hostTriple()`,
`hasNativeManifest(root)`, `manifestPath(root)` and `nativeSourceDirs(root)` are exported for
custom scripts. `nativeAddonPlugin({ root, triples, targetDir })` is exported for custom
Vite/Rolldown builds. See Chord's [`scripting.md`](https://github.com/KeyChord/Chord/blob/dev/scripting.md#native-code)
for the complete authoring contract.

## Development

This repository uses Vite+ with pnpm (`packageManager` in `package.json`): install dependencies
with `vp install`, build `exports/` with `vp pack`, and run the tests with `vp run test`
(`bun test --isolate`).

The KeyChord/chords workspace links `@keychord/config` to a sibling checkout of this repository.
Run `vp pack` here after changing the config, because consumers load its built `exports/` entry.

### Publishing this package

`pnpm pack` and `pnpm publish` run the `prepack` lifecycle automatically. It rebuilds the package
with `vp pack` and verifies that the runtime export points to compiled JavaScript, its declaration
file exists, and every CLI entry exists. Publication fails before creating a tarball if an export
points back into `src/` or to a missing file; `publishConfig.exports` is deliberately not used.

Releases are published by the `Publish` workflow with npm trusted publishing, so there is no npm
token to keep. Bump `version` in `package.json`, commit, then push a matching tag:

```sh
git tag -a v1.2.3 -m v1.2.3 && git push origin main v1.2.3
```

The workflow checks that the tag matches the version, runs the tests, packs the package and
publishes the tarball with a provenance attestation.
