//! Bun's JS/TS/JSX transpiler (`bun_js_parser` + `bun_js_printer`) behind a pointer+length C ABI.
//!
//! Mirrors the no-bundle path of `bun_bundler::Transpiler` (`bundler/cache.rs` parse,
//! `print_ast_esm_ascii` print) without the resolver or macros. Defines and Bun's data loaders apply to
//! `Bun.Transpiler` only (`runtime`, `options_c`). `scan` reports the imports and exports of the same parse
//! (`Bun.Transpiler#scan`).

// The C/C++ stand-ins the parser and printer link against.
use bun_wasm_stubs as _;
// bun_sys declares bun_sys_host_* (syscalls), as `bun_sys.*` imports: only `import.meta.glob` (`IMPORT_META_GLOB`) calls them.
use bun_sys_host as _;

use bun_alloc::Arena;
use bun_js_parser::{Define, Parser, ParserOptions, options};
use bun_js_printer as printer;

pub mod apis;
pub mod debug;
pub mod runtime;
use runtime::Data;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Loader {
    Js,
    Jsx,
    Ts,
    Tsx,
    /// `json`, `toml`, `text`, ...: for `Bun.Transpiler`; never parsed as JS.
    Data(Data),
}

impl Loader {
    /// The `transpile_flags_c` loader number: 0 js, 1 jsx, 2 ts, 3 tsx, 4 json, 5 jsonc, 6 json5, 7 toml, 8 yaml,
    /// 9 xml, 10 text, 11 md.
    pub fn from_u32(n: u32) -> Option<Loader> {
        Some(match n {
            0 => Loader::Js,
            1 => Loader::Jsx,
            2 => Loader::Ts,
            3 => Loader::Tsx,
            4 => Loader::Data(Data::Json),
            5 => Loader::Data(Data::Jsonc),
            6 => Loader::Data(Data::Json5),
            7 => Loader::Data(Data::Toml),
            8 => Loader::Data(Data::Yaml),
            9 => Loader::Data(Data::Xml),
            10 => Loader::Data(Data::Text),
            11 => Loader::Data(Data::Md),
            _ => return None,
        })
    }
}

/// tsconfig `compilerOptions` that change the output, as bits of `transpile_flags_c`'s `flags`.
pub const EXPERIMENTAL_DECORATORS: u32 = 1;
pub const EMIT_DECORATOR_METADATA: u32 = 2;
/// Not a tsconfig option: on failure, `Output.ptr` holds the diagnostics as JSON (see `format_json`) instead of text.
pub const DIAGNOSTICS_JSON: u32 = 4;
/// Not a tsconfig option: output as `Bun.Transpiler` prints it (no JSX runtime import, no `/* @__PURE__ */`
/// annotations) instead of as `bun build --no-bundle`.
pub const RUNTIME_TRANSPILER: u32 = 8;
/// Not a tsconfig option: a file that uses a free `require` starts with `var {require}=import.meta;`, as Bun's printer
/// gives ES modules for its runtime (`bun build --no-bundle --target=bun`). Bun only does it for ES modules; with this
/// flag a file it would run as CommonJS gets it too, as the playground runs every transpiled file as an ES module.
pub const IMPORT_META_REQUIRE: u32 = 16;
/// `Bun.Transpiler` options (`minifyWhitespace`, `minify`, `trimUnusedImports`, `deadCodeElimination: false`,
/// `treeShaking`, `inline`), as Bun's runtime transpiler passes them to the parser and printer.
pub const MINIFY_WHITESPACE: u32 = 32;
pub const MINIFY_SYNTAX: u32 = 64;
pub const MINIFY_IDENTIFIERS: u32 = 128;
pub const TRIM_UNUSED_IMPORTS: u32 = 256;
pub const NO_DEAD_CODE_ELIMINATION: u32 = 512;
pub const TREE_SHAKING: u32 = 1024;
pub const INLINE: u32 = 2048;
/// For `module_kind`: the nearest package.json's `"type"` (`commonjs`, `module`; neither bit = no `"type"`).
pub const PACKAGE_TYPE_COMMONJS: u32 = 4096;
pub const PACKAGE_TYPE_MODULE: u32 = 8192;
/// Not a tsconfig option: an ES module as the body of a function of `hmr`, for the playground's synchronous
/// `require()` of one. Bun's dev-server (HMR) output: its exports become `hmr.exports = { ... }` (getters for live
/// bindings), `import.meta` `hmr.importMeta`, `import(x)` `hmr.dynamicImport(x)`, `require(x)` `hmr.require(x)` (a free
/// `require` otherwise is `hmr.importMeta.require`); its imports, which the dev server's linker turns into requires,
/// become `var ns = hmr.importSync("spec");` here, hoisted. A module with top-level await fails with Bun's error.
pub const SYNC_ESM: u32 = 16384;
/// Not a tsconfig option: the output is the JS, a NUL byte, then the source map's `mappings` (VLQ, one source,
/// lines and columns of the JS as returned, its first line's `require` declaration included).
pub const SOURCE_MAP: u32 = 32768;
/// `Bun.Transpiler`'s `target: "bun"`: printed as Bun's runtime prints for itself (the `IS_BUN` printer: ASCII-only
/// strings, `var {require}=import.meta;` in an ES module), `using` not lowered.
pub const TARGET_BUN: u32 = 65536;
/// Not a tsconfig option: instrument the file for the playground's step debugger (see `debug`). The output ends in
/// a NUL byte and the probe table (JSON), after the source map's `mappings` if there are any.
pub const DEBUG: u32 = 131072;
/// Not a tsconfig option: expand `import.meta.glob(...)` as Bun's runtime does (`ImportMetaGlobMode::Expand`), walking
/// the host's file system (the `bun_sys` imports; the VFS in the playground, whose root is the project's). A relative
/// `path` is taken from the root (`/` before it), as the parser needs the importer's absolute path.
pub const IMPORT_META_GLOB: u32 = 262144;
/// Not a tsconfig option: a test file or preload of `bun test` (Bun's `TestRunRole::EntryPoint`). Top-level
/// `vi.mock()`, `jest.mock()` and `vi.hoisted()` move above the imports, which become `await import()`; the test
/// globals it uses without binding them are imported from `bun:test` (or `vitest`, see `VITEST_GLOBALS`).
pub const TEST_ENTRY: u32 = 524288;
/// With `TEST_ENTRY`: bunfig.toml's `[test] globals = "vitest"`, so the globals come from `vitest`.
pub const VITEST_GLOBALS: u32 = 1048576;
/// Not a tsconfig option: a CommonJS module the host runs as the body of `function (exports, require, module,
/// __filename, __dirname)`. Parsed as Bun's runtime parses one (`commonjs_at_runtime`, `.cjs`): `this` is `exports`,
/// `__dirname` and `__filename` are the function's, and with `IMPORT_META_GLOB` an eager glob throws Bun's error
/// instead of adding import statements. `import.meta` stays as written (Bun's wrapper passes it as a sixth argument;
/// the host provides it). A file with ES module syntax stays an ES module.
pub const COMMONJS: u32 = 2097152;

/// tsconfig `compilerOptions` for JSX, as strings ("" = not set). Per-file pragmas still win.
#[derive(Clone, Default, Debug)]
pub struct Jsx {
    /// `jsx`: `react`, `react-jsx`, `react-jsxdev`, ... (`preserve` and unknown values are ignored, as in Bun).
    pub jsx: Vec<u8>,
    pub import_source: Vec<u8>,
    pub factory: Vec<u8>,
    pub fragment_factory: Vec<u8>,
}

impl Jsx {
    /// The four fields separated by NUL bytes (`jsx_c`'s format); missing trailing fields are unset.
    pub fn parse(bytes: &[u8]) -> Jsx {
        let mut it = bytes.split(|&b| b == 0).map(<[u8]>::to_vec);
        Jsx {
            jsx: it.next().unwrap_or_default(),
            import_source: it.next().unwrap_or_default(),
            factory: it.next().unwrap_or_default(),
            fragment_factory: it.next().unwrap_or_default(),
        }
    }

    /// The parser's pragma, as Bun's `TSConfigJSON` parse plus `merge_jsx` build it from the defaults.
    fn pragma(&self, production: bool) -> options::JSX::Pragma {
        use options::JSX::{Pragma, RUNTIME_MAP};
        let mut out = Pragma::default();
        // `BundleOptions::set_production`, before the tsconfig is merged.
        out.development = !production;
        if let Some(f) = Pragma::member_list_to_components_if_different(&out.factory, &self.factory) {
            out.factory = f;
        }
        if let Some(f) = Pragma::member_list_to_components_if_different(&out.fragment, &self.fragment_factory) {
            out.fragment = f;
        }
        if !self.jsx.is_empty() && self.jsx.len() <= 12 {
            if let Some(r) = RUNTIME_MAP.get(&self.jsx.to_ascii_lowercase()[..]) {
                out.runtime = r.runtime;
                if let Some(dev) = r.development {
                    out.development = dev;
                }
            }
        }
        if !self.import_source.is_empty() {
            // `merge_jsx` copies only `import_source` (not `package_name`).
            let mut p = Pragma::default();
            p.package_name = self.import_source.clone().into();
            p.set_import_source();
            out.import_source = p.import_source;
        }
        out
    }
}

thread_local! {
    /// Set by `jsx_c`; applies to every later call.
    static JSX: core::cell::RefCell<Jsx> = Default::default();
}

/// Transpiled JS on success; formatted diagnostics on failure.
pub fn transpile(path: &[u8], source: &[u8], loader: Loader, flags: u32) -> Result<Vec<u8>, Vec<u8>> {
    transpile_with(path, source, loader, flags, None)
}

/// Replaces an import record's specifier: `(specifier, kind)` -> `Some(new)` or `None` to keep it.
pub type Resolver<'r> = &'r mut dyn FnMut(&[u8], u32) -> Option<Vec<u8>>;

/// Record kinds passed to the resolver (`bun_ast::ImportKind`).
pub const KIND_STMT: u32 = 2;
pub const KIND_DYNAMIC: u32 = 4;
/// Added to the kind of a source phase import (`import source x from`, `import.source(x)`): the host's module for it must
/// have the source as its default export.
pub const KIND_SOURCE_PHASE: u32 = 256;
/// Not an import: with `IMPORT_META_GLOB`, the parser asks where an aliased pattern (`@/pages/*`) is (see the ABI).
pub const KIND_GLOB_ALIAS: u32 = 512;

/// `transpile`, with each `import`/`export ... from`/`import("x")` specifier (from Bun's import records, so
/// never text inside strings, templates or comments) passed through `resolve` before printing.
/// `require()` and `require.resolve()` records are left alone.
pub fn transpile_with(path: &[u8], source: &[u8], loader: Loader, flags: u32, resolve: Option<Resolver>) -> Result<Vec<u8>, Vec<u8>> {
    with_ast(path, source, loader, flags, |mut ast, arena, src| {
        // Bun parses with `allow_runtime` off, so a `require("x")` has no import record there and its path stays in the
        // character frequency the minifier names symbols by (`compute_character_frequency` subtracts the records'
        // paths). This parser keeps those records: count their paths back in.
        if flags & MINIFY_IDENTIFIERS != 0 {
            if let Some(freq) = ast.char_freq.as_deref_mut() {
                for record in ast.import_records.iter().filter(|r| r.kind == bun_ast::ImportKind::Require) {
                    freq.scan(record.path.text, 1);
                }
            }
        }
        if flags & SYNC_ESM != 0 {
            if !ast.top_level_await_keyword.is_empty() {
                return Err(format!("require() async module \"{}\" is unsupported. use \"await import()\" instead.", String::from_utf8_lossy(path)).into_bytes());
            }
            hoist_imports_as_requires(&mut ast, arena);
        }
        let table = if flags & DEBUG != 0 { debug::instrument(&mut ast, arena, path, source) } else { Vec::new() };
        let table: &[u8] = &table;
        let tail: &[u8] = if flags & DEBUG != 0 { b"\0" } else { b"" };
        if let Some(resolve) = resolve {
            for record in ast.import_records.iter_mut() {
                let kind = record.kind as u32;
                if (kind != KIND_STMT && kind != KIND_DYNAMIC) || record.flags.contains(bun_ast::ImportRecordFlags::IS_UNUSED) {
                    continue;
                }
                // A browser can't parse `import source`: printed as a plain import of a module whose default export is
                // the source (`import.source(x)` as `import(x).then((m) => m.default)`), as Bun's browser bundles do.
                let kind = if record.phase == bun_ast::ImportPhase::Source {
                    record.phase = bun_ast::ImportPhase::Evaluation;
                    record.flags.insert(bun_ast::ImportRecordFlags::IMPORTS_BUNDLED_SOURCE);
                    kind | KIND_SOURCE_PHASE
                } else {
                    kind
                };
                if let Some(new) = resolve(record.path.text, kind) {
                    record.path.text = arena.alloc_slice_copy(&new);
                }
                // Since Bun 1.5 the printer keeps `with { type: "json" }` (and "css"), and a browser then wants the
                // served file to be JSON (or CSS); the module server serves every file as a JavaScript module.
                record.attributes = Default::default();
            }
        }
        let export_star = if flags & SYNC_ESM != 0 { export_star_line(&ast) } else { Vec::new() };
        let export_star: &[u8] = &export_star;

        let symbols = bun_ast::symbol::Map::init_with_one_list(
            core::mem::replace(&mut ast.symbols, bun_alloc::ArenaVec::new_in(arena))
                .into_iter()
                .collect(),
        );
        let opts = printer::Options {
            bundling: false,
            require_ref: Some(ast.require_ref),
            // `COMMONJS`: the parser's `$Bun_import_meta` was the wrapper's argument.
            import_meta_ref: if flags & COMMONJS != 0 { bun_ast::Ref::NONE } else { ast.import_meta_ref },
            hmr_ref: ast.wrapper_ref,
            print_dce_annotations: flags & RUNTIME_TRANSPILER == 0,
            minify_whitespace: flags & MINIFY_WHITESPACE != 0,
            minify_syntax: flags & MINIFY_SYNTAX != 0,
            minify_identifiers: flags & MINIFY_IDENTIFIERS != 0,
            module_type: if flags & SYNC_ESM != 0 { options::bundle_enums::Format::InternalBakeDev } else { options::bundle_enums::Format::Esm },
            target: if flags & TARGET_BUN != 0 { bun_ast::Target::Bun } else { bun_ast::Target::Browser },
            ..Default::default()
        };
        // `uses_require_ref` means `require` is unbound, so the declaration never collides.
        let require: &[u8] = match () {
            _ if !ast.uses_require_ref || flags & TARGET_BUN != 0 => b"",
            _ if flags & SYNC_ESM != 0 => b"var require = hmr.importMeta.require;",
            _ if flags & IMPORT_META_REQUIRE != 0 => b"var {require}=import.meta;",
            _ => b"",
        };
        let mut writer = printer::BufferPrinter::init(printer::BufferWriter::init());
        if flags & SOURCE_MAP != 0 {
            let chunk = core::cell::Cell::new(None::<bun_sourcemap::Chunk>);
            let printed = printer::print_ast(&mut writer, arena, &ast, symbols, src, printer::Options { source_map_handler: Some(&chunk), ..opts }, false, true);
            let chunk = chunk.take();
            return match printed {
                Ok(_) => {
                    let mappings = chunk.map(|c| c.buffer.list.to_vec()).unwrap_or_default();
                    Ok([require, writer.ctx.written(), export_star, b"\0", &shift_first_column(&mappings, require.len() as i64), tail, table].concat())
                }
                Err(e) => Err(format!("print failed: {e:?}").into_bytes()),
            };
        }
        let printed = if flags & TARGET_BUN != 0 {
            printer::print_ast(&mut writer, arena, &ast, symbols, src, opts, true, false)
        } else {
            printer::print_ast(&mut writer, arena, &ast, symbols, src, opts, false, false)
        };
        match printed {
            Ok(_) => Ok([require, writer.ctx.written(), export_star, tail, table].concat()),
            Err(e) => Err(format!("print failed: {e:?}").into_bytes()),
        }
    })
}

const BASE64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// `mappings` with the generated column of the first line's first segment moved by `by` (the later segments are
/// relative to it): for text put before the printed code on its first line.
fn shift_first_column(mappings: &[u8], by: i64) -> Vec<u8> {
    if by == 0 || mappings.first().is_none_or(|&c| c == b';') {
        return mappings.to_vec();
    }
    // The first VLQ value: 5 bits per digit, continuation bit 32, sign in the lowest bit.
    let (mut value, mut shift, mut end) = (0i64, 0, 0);
    for (i, &c) in mappings.iter().enumerate() {
        let Some(digit) = BASE64.iter().position(|&b| b == c) else { return mappings.to_vec() };
        value |= ((digit & 31) as i64) << shift;
        shift += 5;
        if digit & 32 == 0 {
            end = i + 1;
            break;
        }
    }
    let column = if value & 1 != 0 { -(value >> 1) } else { value >> 1 } + by;
    let mut vlq = if column < 0 { ((-column) << 1) | 1 } else { column << 1 };
    let mut out = Vec::with_capacity(mappings.len() + 4);
    loop {
        let mut digit = (vlq & 31) as usize;
        vlq >>= 5;
        if vlq > 0 {
            digit |= 32;
        }
        out.push(BASE64[digit]);
        if vlq == 0 {
            break;
        }
    }
    out.extend_from_slice(&mappings[end..]);
    out
}

/// For `SYNC_ESM`: every import statement (left by the HMR transform, which rewrote the uses of its bindings as
/// `ns.name`) becomes `var ns = hmr.importSync("spec");` (a bare one `hmr.importSync("spec");`), in order at the top.
///
/// Bun's dev server then puts the module in a closure with its declarations and the `[var namespace =] hmr.namespace =
/// { ... }` that the HMR transform ends with, and returns the rest as a body to run later
/// (`convert_stmts_for_chunk_for_dev_server`, `generate_code_for_file_in_chunk_js`). Run here as one function, the
/// namespace moves up behind the imports: what it holds then are hoisted functions, getters and placeholders that the
/// body fills in. A re-exported import becomes a getter (the dev server's `hmr.reexports` table), so it stays live.
/// The names of `export * from` are the runtime's to define: see `export_star_line`.
fn hoist_imports_as_requires<'a>(ast: &mut bun_ast::Ast<'a>, arena: &'a Arena) {
    use bun_ast::{Binding, E, Expr, ExprNodeList, G, S, Stmt, StmtData, b};
    use bun_collections::VecExt as _;
    let hmr = Expr::init_identifier(ast.wrapper_ref, bun_ast::Loc::EMPTY);
    let mut requires: Vec<Stmt> = Vec::new();
    let mut namespaces: Vec<bun_ast::Ref> = Vec::new();
    for part in ast.parts.iter_mut() {
        let mut rest: Vec<Stmt> = Vec::new();
        for stmt in part.stmts.slice().iter() {
            let StmtData::SImport(st) = &stmt.data else {
                rest.push(*stmt);
                continue;
            };
            let record = &ast.import_records.as_slice()[st.import_record_index as usize];
            let call = Expr::init(
                E::Call {
                    target: Expr::init(E::Dot { target: hmr, name: b"importSync".into(), name_loc: stmt.loc, ..Default::default() }, stmt.loc),
                    args: ExprNodeList::from_slice(&[Expr::init(E::String { data: record.path.text.into(), ..Default::default() }, record.range.loc)]),
                    ..Default::default()
                },
                stmt.loc,
            );
            let bare = st.star_name_loc.is_empty() && st.items.len() == 0 && st.default_name.is_none();
            if !bare && !namespaces.contains(&st.namespace_ref) {
                namespaces.push(st.namespace_ref);
            }
            requires.push(if bare {
                Stmt::alloc(S::SExpr { value: call, ..Default::default() }, stmt.loc)
            } else {
                Stmt::alloc(
                    S::Local {
                        kind: bun_ast::LocalKind::KVar,
                        decls: G::DeclList::from_slice(&[G::Decl {
                            binding: Binding::alloc(arena, b::Identifier { r#ref: st.namespace_ref }, stmt.loc),
                            value: Some(call),
                        }]),
                        ..Default::default()
                    },
                    stmt.loc,
                )
            });
        }
        if rest.len() != part.stmts.slice().len() {
            part.stmts = bun_ast::StoreSlice::new_mut(arena.alloc_slice_copy(&rest));
        }
    }
    // As `generate_code_for_file_in_chunk_js`: a module that only declares has no body, and the namespace follows it.
    let has_body = ast.parts.iter().flat_map(|part| part.stmts.slice()).any(|stmt| !stmt.declares_without_running() && !is_namespace_stmt(ast.wrapper_ref, stmt));
    if has_body {
        requires.extend(take_namespace_stmt(ast, arena));
    } else {
        reexports_as_getters(ast, arena);
    }
    if let Some(first) = ast.parts.iter_mut().next() {
        requires.extend_from_slice(first.stmts.slice());
        first.stmts = bun_ast::StoreSlice::new_mut(arena.alloc_slice_copy(&requires));
    }
    rename_namespaces(ast, arena, &namespaces);
}

/// For `SYNC_ESM`: `hmr.exportStar = ["spec", ...]`, the (resolved) paths of the module's `export * from`. The runtime
/// adds their names, but `default` and those the module defines itself, as Bun's dev server runtime does.
fn export_star_line(ast: &bun_ast::Ast<'_>) -> Vec<u8> {
    let records = ast.import_records.as_slice();
    let mut line = Vec::new();
    for (i, &index) in ast.export_star_import_records.iter().enumerate() {
        line.extend_from_slice(if i == 0 { b"\nhmr.exportStar = [" } else { b", " });
        json_str(&mut line, records[index as usize].path.text);
    }
    if !line.is_empty() {
        line.extend_from_slice(b"];\n");
    }
    line
}

/// The object of the HMR transform's `[var namespace =] hmr.namespace = { ... }` (`namespace_assignment` in Bun's linker).
fn namespace_object(hmr: bun_ast::Ref, stmt: &bun_ast::Stmt) -> Option<bun_ast::StoreRef<bun_ast::E::Object>> {
    use bun_ast::{ExprData, G, StmtData};
    let value = match &stmt.data {
        StmtData::SExpr(st) => st.value,
        StmtData::SLocal(st) => match &st.decls[..] {
            [G::Decl { value: Some(value), .. }] => *value,
            _ => return None,
        },
        _ => return None,
    };
    let ExprData::EBinary(bin) = value.data else { return None };
    let ExprData::EDot(dot) = bin.left.data else { return None };
    let is_hmr = matches!(dot.target.data, ExprData::EIdentifier(id) if id.ref_.eql(hmr));
    if bin.op != bun_ast::OpCode::BinAssign || dot.name.slice() != b"namespace" || !is_hmr {
        return None;
    }
    match bin.right.data {
        ExprData::EObject(object) => Some(object),
        _ => None,
    }
}

fn is_namespace_stmt(hmr: bun_ast::Ref, stmt: &bun_ast::Stmt) -> bool {
    namespace_object(hmr, stmt).is_some()
}

/// Each re-exported import (an import identifier) of the namespace as a getter, as the dev server's `take_reexports`
/// makes `get abc() { return abc }` for a built-in.
fn getters_for_reexports<'a>(mut object: bun_ast::StoreRef<bun_ast::E::Object>, arena: &'a Arena) {
    use bun_ast::{E, Expr, ExprData, G, S, Stmt};
    for property in object.properties.iter_mut() {
        let Some(value) = property.value else { continue };
        if property.kind != G::PropertyKind::Normal || !matches!(value.data, ExprData::EImportIdentifier(_)) {
            continue;
        }
        let body = arena.alloc_slice_copy(&[Stmt::alloc(S::Return { value: Some(value) }, value.loc)]);
        property.kind = G::PropertyKind::Get;
        property.value = Some(Expr::init(
            E::Function {
                func: G::Fn { body: G::FnBody { stmts: bun_ast::StoreSlice::new_mut(body), loc: value.loc }, ..Default::default() },
            },
            value.loc,
        ));
    }
}

fn reexports_as_getters<'a>(ast: &mut bun_ast::Ast<'a>, arena: &'a Arena) {
    let hmr = ast.wrapper_ref;
    if let Some(object) = ast.parts.iter().flat_map(|part| part.stmts.slice()).find_map(|stmt| namespace_object(hmr, stmt)) {
        getters_for_reexports(object, arena);
    }
}

/// Removes the HMR transform's namespace statement from the module and returns it, its re-exports as getters.
fn take_namespace_stmt<'a>(ast: &mut bun_ast::Ast<'a>, arena: &'a Arena) -> Option<bun_ast::Stmt> {
    let hmr = ast.wrapper_ref;
    for part in ast.parts.iter_mut().rev() {
        let stmts = part.stmts.slice();
        let Some(at) = stmts.iter().rposition(|stmt| is_namespace_stmt(hmr, stmt)) else { continue };
        let stmt = stmts[at];
        let mut rest = stmts.to_vec();
        rest.remove(at);
        part.stmts = bun_ast::StoreSlice::new_mut(arena.alloc_slice_copy(&rest));
        getters_for_reexports(namespace_object(hmr, &stmt).unwrap(), arena);
        return Some(stmt);
    }
    None
}

/// Bun names a namespace after its path (`export * from "./const.mjs"` declares `const`) and leaves clashes to the
/// bundler's renamer, which doesn't run here: one that is a reserved word or another symbol's name gets a number, as
/// the renamer gives it. The module's own `import * as ns` keeps its name for a direct `eval` unless it can't.
fn rename_namespaces<'a>(ast: &mut bun_ast::Ast<'a>, arena: &'a Arena, refs: &[bun_ast::Ref]) {
    use bun_ast::lexer_tables::{is_strict_mode_reserved_word, keyword};
    use std::collections::HashSet;
    if refs.is_empty() {
        return;
    }
    let own = |r: &bun_ast::Ref| ast.module_scope.members.values().any(|m| m.ref_ == *r);
    let (mut order, generated): (Vec<_>, Vec<_>) = refs.iter().copied().partition(own);
    let generated_ids: HashSet<u32> = generated.iter().map(|r| r.inner_index()).collect();
    let taken: HashSet<Vec<u8>> = ast.symbols.iter().enumerate().filter(|(i, _)| !generated_ids.contains(&(*i as u32))).map(|(_, s)| s.original_name.to_vec()).collect();
    let own_count = order.len();
    order.extend(generated);
    let reserved = |n: &[u8]| keyword(n).is_some() || is_strict_mode_reserved_word(n) || matches!(n, b"arguments" | b"eval" | b"undefined" | b"NaN" | b"Infinity");
    let mut assigned: HashSet<Vec<u8>> = HashSet::new();
    for (i, r) in order.iter().enumerate() {
        let symbol = &mut ast.symbols[r.inner_index() as usize];
        let original = symbol.original_name.to_vec();
        let base = bun_core::fmt::fmt_identifier(&original).to_string().into_bytes();
        let mut name = base.clone();
        let mut n = 1;
        while reserved(&name) || assigned.contains(&name) || (i >= own_count && taken.contains(&name)) {
            n += 1;
            name = [&base[..], n.to_string().as_bytes()].concat();
        }
        if name != original {
            symbol.original_name = arena.alloc_slice_copy(&name);
        }
        assigned.insert(name);
    }
}

/// What `Bun.Transpiler#scan` reports, from the same parse as `transpile`:
/// `{"imports":[{"kind":"import-statement",..,"path":..}],"exports":[..]}`. The imports are the parser's import
/// records without internal ones and `require()` calls (as `named_imports_to_js` in Bun's `JSTranspiler.rs`, with
/// `trimUnusedImports` off), `kind` is `ImportKind::label`; the exports are the named exports, sorted.
pub fn scan(path: &[u8], source: &[u8], loader: Loader, flags: u32) -> Result<Vec<u8>, Vec<u8>> {
    with_ast(path, source, loader, flags, |ast, _, _| {
        let mut out = b"{\"imports\":[".to_vec();
        // Bun's `scan` never lists `require()` calls (its scan pass, `scan_imports`, does).
        // With `trimUnusedImports`, nor the imports the parser found unused (`named_imports_to_js`).
        let trim = flags & TRIM_UNUSED_IMPORTS != 0;
        let records = ast.import_records.iter().filter(|r| r.kind != bun_ast::ImportKind::Require);
        import_records_json(&mut out, records.filter(|r| !(trim && r.flags.contains(bun_ast::ImportRecordFlags::IS_UNUSED))));
        out.extend_from_slice(b"],\"exports\":[");
        let mut names: Vec<&[u8]> = ast.named_exports.keys().iter().map(|k| &**k).collect();
        names.sort_unstable();
        for (i, name) in names.iter().enumerate() {
            if i > 0 {
                out.push(b',');
            }
            json_str(&mut out, name);
        }
        out.extend_from_slice(b"]}");
        Ok(out)
    })
}

/// Whether Bun's runtime runs the file as CommonJS: `cjs` or `esm`. Parsed as Bun's runtime transpiler parses
/// (`commonjs_at_runtime`, the package's `"type"` as `module_type`, see `PACKAGE_TYPE_*`), its verdict is the module
/// loader's `is_commonjs_module`: an export or top-level await makes an ES module, a free `module`/`exports` (or
/// top-level `this`, `return`, `with`) CommonJS, else the package type decides; with none, an import statement means
/// ESM and a free `require`, `__dirname`, `__filename` or `"use strict"` CommonJS. The extension plays no part, as in
/// Bun. CommonJS features next to an import statement are Bun's error.
pub fn module_kind(path: &[u8], source: &[u8], loader: Loader, flags: u32) -> Result<Vec<u8>, Vec<u8>> {
    if let Loader::Data(_) = loader {
        return Ok(b"esm".to_vec());
    }
    with_ast_opts(path, source, loader, flags, true, |ast, _, _| {
        let cjs = ast.has_commonjs_export_names || ast.exports_kind == bun_ast::ExportsKind::Cjs;
        Ok(if cjs { b"cjs".to_vec() } else { b"esm".to_vec() })
    })
}

/// What `Bun.Transpiler#scanImports` reports: the import records of Bun's quick scan pass
/// (`Parser::scan_imports`, as `bun_bundler::cache::JavaScript::scan`), as `[{"kind":..,"path":..}]`.
pub fn scan_imports(path: &[u8], source: &[u8], loader: Loader, flags: u32) -> Result<Vec<u8>, Vec<u8>> {
    if let Loader::Data(_) = loader {
        return Err(b"Only JavaScript-like files support this fast path".to_vec());
    }
    let rt = runtime::Taken::take();
    let empty = Define::default();
    let define = rt.get().map_or(&empty, |r| &*r.define);
    let arena = Arena::new();
    let mut ast_alloc = bun_ast::ASTMemoryAllocator::borrowing(&arena);
    let _ast_scope = ast_alloc.enter();
    let src = bun_ast::Source::init_path_string(path, source);
    let mut log = bun_ast::Log::init();
    let mut result = bun_js_parser::ScanPassResult::init();
    let opts = parser_options(loader, flags, rt.get());
    let ok = Parser::init(opts, &mut log, &src, define, &arena).and_then(|p| p.scan_imports(&mut result)).is_ok();
    if !ok || log.errors.get() > 0 {
        return Err(if flags & DIAGNOSTICS_JSON != 0 { format_json(&log) } else { format_log(&log) });
    }
    let mut out = b"[".to_vec();
    import_records_json(&mut out, result.import_records.iter());
    out.push(b']');
    Ok(out)
}

/// `{"kind":..,"path":..}` for each record but internal ones, comma-separated.
fn import_records_json<'r, 'a: 'r>(out: &mut Vec<u8>, records: impl Iterator<Item = &'r bun_ast::ImportRecord<'a>>) {
    let mut first = true;
    for record in records {
        if record.flags.contains(bun_ast::ImportRecordFlags::IS_INTERNAL) {
            continue;
        }
        if !first {
            out.push(b',');
        }
        first = false;
        out.extend_from_slice(b"{\"kind\":");
        json_str(out, record.kind.label());
        out.extend_from_slice(b",\"path\":");
        json_str(out, record.path.text);
        out.push(b'}');
    }
}

fn parser_options<'r>(loader: Loader, flags: u32, rt: Option<&'r runtime::Runtime>) -> ParserOptions<'static, 'r> {
    let loader = match loader {
        Loader::Js => bun_ast::Loader::Js,
        Loader::Jsx => bun_ast::Loader::Jsx,
        Loader::Ts => bun_ast::Loader::Ts,
        Loader::Tsx => bun_ast::Loader::Tsx,
        Loader::Data(_) => unreachable!("data loaders aren't parsed as JS"),
    };
    let mut opts = ParserOptions::init(JSX.with(|j| j.borrow().pragma(rt.is_some_and(|r| r.production))), loader);
    // As `bun build --no-bundle --target=browser` sets them (`bundler/transpiler.rs`).
    opts.features.auto_import_jsx = flags & RUNTIME_TRANSPILER == 0;
    opts.features.no_macros = true;
    opts.features.top_level_await = true;
    // JavaScriptCore runs `using` itself.
    opts.features.lower_using = flags & TARGET_BUN == 0;
    // As `bundler/transpiler.rs`: either tsconfig option means TypeScript's legacy decorators.
    let legacy = flags & (EXPERIMENTAL_DECORATORS | EMIT_DECORATOR_METADATA) != 0;
    opts.features.emit_decorator_metadata = flags & EMIT_DECORATOR_METADATA != 0;
    opts.features.standard_decorators = !loader.is_typescript() || !legacy;
    // `Bun.Transpiler`'s options, as `bundler/transpiler.rs` passes them on.
    opts.features.minify_syntax = flags & MINIFY_SYNTAX != 0;
    opts.features.minify_identifiers = flags & MINIFY_IDENTIFIERS != 0;
    // Not `minify_whitespace`: only Bun's bundler gives it to the parser (it turns `new Array(0)` into `[]`).
    opts.features.dead_code_elimination = flags & NO_DEAD_CODE_ELIMINATION == 0;
    opts.features.trim_unused_imports = flags & TRIM_UNUSED_IMPORTS != 0;
    opts.features.inlining = flags & INLINE != 0;
    opts.tree_shaking = flags & TREE_SHAKING != 0;
    if flags & TEST_ENTRY != 0 {
        // As `bun test` parses one (`jsc_hooks.rs`); Bun's runtime has tree shaking on (target bun), and the mocks
        // are only hoisted with it.
        opts.features.test_role = bun_ast::runtime::TestRunRole::EntryPoint;
        opts.features.vitest_globals = flags & VITEST_GLOBALS != 0;
        opts.tree_shaking = true;
    }
    if flags & SYNC_ESM != 0 {
        opts.features.hot_module_reloading = true;
        opts.tree_shaking = false;
    }
    if flags & IMPORT_META_GLOB != 0 {
        // The glob's `/` is the top-level directory (the cwd in Bun): the VFS root here.
        static ROOT: std::sync::Once = std::sync::Once::new();
        ROOT.call_once(|| _ = bun_paths::fs::FileSystem::init(b"/"));
        opts.import_meta_glob = bun_js_parser::ImportMetaGlobMode::Expand;
    }
    // As `bundler/transpiler.rs`: an empty map is none.
    opts.replace_exports = rt.map(|rt| &rt.replace_exports).filter(|it| !it.is_empty());
    opts
}

/// Parses `source` as `bun build --no-bundle --target=browser` does and hands the AST to `f`; parse errors are
/// formatted per `flags` (`DIAGNOSTICS_JSON`).
fn with_ast(
    path: &[u8],
    source: &[u8],
    loader: Loader,
    flags: u32,
    f: impl for<'a> FnOnce(bun_ast::Ast<'a>, &'a Arena, &bun_ast::Source) -> Result<Vec<u8>, Vec<u8>>,
) -> Result<Vec<u8>, Vec<u8>> {
    with_ast_opts(path, source, loader, flags, false, f)
}

/// `with_ast`; `runtime_module` parses for `module_kind`.
fn with_ast_opts(
    path: &[u8],
    source: &[u8],
    loader: Loader,
    flags: u32,
    runtime_module: bool,
    f: impl for<'a> FnOnce(bun_ast::Ast<'a>, &'a Arena, &bun_ast::Source) -> Result<Vec<u8>, Vec<u8>>,
) -> Result<Vec<u8>, Vec<u8>> {
    // Declared before the arena: the parser borrows the define table for as long as the AST lives.
    let rt = runtime::Taken::take();
    let empty = Define::default();
    let define = rt.get().map_or(&empty, |r| &*r.define);
    let arena = Arena::new();
    let mut ast_alloc = bun_ast::ASTMemoryAllocator::borrowing(&arena);
    let _ast_scope = ast_alloc.enter();

    let absolute;
    let path = if flags & IMPORT_META_GLOB != 0 && !path.starts_with(b"/") {
        absolute = [b"/", path].concat();
        &absolute[..]
    } else {
        path
    };
    let src = bun_ast::Source::init_path_string(path, source);
    let mut log = bun_ast::Log::init();

    let fail = |log: &bun_ast::Log| if flags & DIAGNOSTICS_JSON != 0 { format_json(log) } else { format_log(log) };
    if let Loader::Data(data) = loader {
        // As `Transpiler::parse`: an empty (or blank and short) file is an empty module, unless it's text.
        let blank = source.is_empty() || (source.len() < 33 && source.iter().all(|c| b"\n\r ".contains(c)));
        if blank && data != Data::Text {
            return f(bun_ast::Ast::empty_in(&arena), &arena, &src);
        }
        return match runtime::data_ast(data, &src, &mut log, &arena) {
            // `Bun.Transpiler` fails on warnings too (a duplicate JSON key).
            Some(ast) if log.errors.get() == 0 && (flags & RUNTIME_TRANSPILER == 0 || log.warnings.get() == 0) => f(ast, &arena, &src),
            _ => Err(fail(&log)),
        };
    }
    let mut opts = parser_options(loader, flags, rt.get());
    if runtime_module || flags & COMMONJS != 0 {
        // As the runtime's `ParseOptions { allow_commonjs: true, module_type, .. }` (`jsc_hooks.rs`).
        opts.features.commonjs_at_runtime = true;
        opts.module_type = if flags & (PACKAGE_TYPE_COMMONJS | COMMONJS) != 0 {
            options::ModuleType::Cjs
        } else if flags & PACKAGE_TYPE_MODULE != 0 {
            options::ModuleType::Esm
        } else {
            options::ModuleType::Unknown
        };
    }
    let mut glob_alias = GlobAlias;
    let host: Option<&mut dyn bun_js_parser::Host> = if flags & IMPORT_META_GLOB != 0 { Some(&mut glob_alias) } else { None };
    let parsed = Parser::init(opts, &mut log, &src, define, &arena).and_then(|p| p.parse_with(host, None));
    let mut ast = match parsed {
        Ok(bun_js_parser::Result::Ast(ast)) if log.errors.get() == 0 => ast,
        Ok(_) | Err(_) => return Err(fail(&log)),
    };
    if flags & COMMONJS != 0 {
        unwrap_commonjs(&mut ast, &arena);
    }
    f(*ast, &arena, &src)
}

/// For `COMMONJS`: the parser wraps a CommonJS module in `(function (exports, require, module, __filename, __dirname,
/// $Bun_import_meta) { ... })` (`WrapMode::BunCommonjs`), which Bun's runtime calls; the host runs the body itself
/// (printed with `import.meta` for `$Bun_import_meta`).
fn unwrap_commonjs<'a>(ast: &mut bun_ast::Ast<'a>, arena: &'a Arena) {
    use bun_ast::{StmtData, expr::Data as ExprData};
    if ast.exports_kind != bun_ast::ExportsKind::Cjs || ast.parts.len() != 1 {
        return;
    }
    let Some(part) = ast.parts.iter_mut().next() else { return };
    let [stmt] = part.stmts.slice() else { return };
    let StmtData::SExpr(s) = &stmt.data else { return };
    let ExprData::EFunction(f) = &s.value.data else { return };
    let body = arena.alloc_slice_copy(f.func.body.stmts.slice());
    part.stmts = bun_ast::StoreSlice::new_mut(body);
}

/// The parser's `Host` for `IMPORT_META_GLOB`: a pattern like `@/pages/*.ts` goes to the host's resolver
/// (`env.resolve_specifier` with `KIND_GLOB_ALIAS`), as Bun's runtime asks its own. Macros are off (`no_macros`).
struct GlobAlias;

impl bun_js_parser::Host for GlobAlias {
    fn call_macro(
        &mut self,
        _: &Arena,
        _: &[u8],
        _: &[u8],
        _: &bun_ast::Log,
        _: &bun_ast::Source,
        _: bun_ast::Range,
        _: bun_ast::Expr,
        _: &[u8],
    ) -> Result<bun_ast::Expr, bun_js_parser::Error> {
        Err(bun_js_parser::Error::MacroFailed)
    }

    fn resolve_glob_alias(&mut self, importer_dir: &[u8], glob: &[u8]) -> Option<(Vec<u8>, Vec<u8>)> {
        let query = [importer_dir, b"\0", glob].concat();
        let answer = host_answer(&query, KIND_GLOB_ALIAS)?;
        let nul = answer.iter().position(|&b| b == 0)?;
        Some((answer[..nul].to_vec(), answer[nul + 1..].to_vec()))
    }
}

fn format_log(log: &bun_ast::Log) -> Vec<u8> {
    let mut out = Vec::new();
    log.msgs.with_taken(|msgs| {
        for msg in msgs.iter() {
            out.extend_from_slice(&msg.data.text);
            out.push(b'\n');
        }
    });
    out
}

pub(crate) fn json_str(out: &mut Vec<u8>, s: &[u8]) {
    out.push(b'"');
    for ch in String::from_utf8_lossy(s).chars() {
        match ch {
            '"' => out.extend_from_slice(b"\\\""),
            '\\' => out.extend_from_slice(b"\\\\"),
            '\n' => out.extend_from_slice(b"\\n"),
            '\r' => out.extend_from_slice(b"\\r"),
            '\t' => out.extend_from_slice(b"\\t"),
            c if (c as u32) < 0x20 => out.extend_from_slice(format!("\\u{:04x}", c as u32).as_bytes()),
            c => out.extend_from_slice(c.encode_utf8(&mut [0; 4]).as_bytes()),
        }
    }
    out.push(b'"');
}

fn json_data(out: &mut Vec<u8>, d: &bun_ast::Data) {
    out.extend_from_slice(b"\"text\":");
    json_str(out, &d.text);
    match &d.location {
        // `line` and `column` are 1-based (Bun's `Location.column` doc says 0-based but the parser emits 1-based), `length` is 0 for "one character"; `column` and `length` count UTF-8 bytes.
        Some(l) if l.line > 0 => {
            out.extend_from_slice(format!(",\"line\":{},\"column\":{},\"length\":{}", l.line, l.column, l.length).as_bytes())
        }
        _ => {}
    }
}

/// `{"diagnostics":[{"severity":"error"|"warning","text":..,"line"?:..,"column"?:..,"length"?:..,"notes":[{"text":..,"line"?..}]}]}`
/// for the messages of `Kind::Err`/`Kind::Warn` (notes and debug/verbose messages are skipped as top-level entries).
fn format_json(log: &bun_ast::Log) -> Vec<u8> {
    let mut out = b"{\"diagnostics\":[".to_vec();
    let mut first = true;
    log.msgs.with_taken(|msgs| {
        for msg in msgs.iter() {
            let severity: &[u8] = match msg.kind {
                bun_ast::Kind::Err => b"error",
                bun_ast::Kind::Warn => b"warning",
                _ => continue,
            };
            if !first {
                out.push(b',');
            }
            first = false;
            out.extend_from_slice(b"{\"severity\":\"");
            out.extend_from_slice(severity);
            out.extend_from_slice(b"\",");
            json_data(&mut out, &msg.data);
            out.extend_from_slice(b",\"notes\":[");
            for (i, note) in msg.notes.iter().enumerate() {
                if i > 0 {
                    out.push(b',');
                }
                out.push(b'{');
                json_data(&mut out, note);
                out.push(b'}');
            }
            out.extend_from_slice(b"]}");
        }
    });
    out.extend_from_slice(b"]}");
    out
}

// ── C ABI ──
//
// Host flow: `alloc` input buffers, write UTF-8, call `transpile`, read the `Output` it returns,
// then `output_free` it and `dealloc` the inputs.

#[repr(C)]
pub struct Output {
    /// 0 = ok (`ptr` is JS), 1 = error (`ptr` is diagnostics), 2 = bad loader.
    pub status: u64,
    pub ptr: *mut u8,
    pub len: usize,
}

#[unsafe(no_mangle)]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(len);
    let p = v.as_mut_ptr();
    core::mem::forget(v);
    p
}

/// # Safety
/// `ptr`/`len` must come from `alloc`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    drop(unsafe { Vec::from_raw_parts(ptr, 0, len) });
}

/// # Safety
/// Both input ranges must be readable.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn transpile_c(
    path: *const u8,
    path_len: usize,
    src: *const u8,
    src_len: usize,
    loader: u32,
) -> *mut Output {
    unsafe { transpile_flags_c(path, path_len, src, src_len, loader, 0) }
}

/// `transpile_c` with tsconfig flags (`EXPERIMENTAL_DECORATORS`, `EMIT_DECORATOR_METADATA`) and `DIAGNOSTICS_JSON`.
///
/// # Safety
/// Both input ranges must be readable.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn transpile_flags_c(
    path: *const u8,
    path_len: usize,
    src: *const u8,
    src_len: usize,
    loader: u32,
    flags: u32,
) -> *mut Output {
    unsafe { run(path, path_len, src, src_len, loader, flags, None) }
}

unsafe fn run(
    path: *const u8,
    path_len: usize,
    src: *const u8,
    src_len: usize,
    loader: u32,
    flags: u32,
    resolve: Option<Resolver>,
) -> *mut Output {
    unsafe { run_with(path, path_len, src, src_len, loader, |path, src, loader| transpile_with(path, src, loader, flags, resolve)) }
}

unsafe fn run_with(
    path: *const u8,
    path_len: usize,
    src: *const u8,
    src_len: usize,
    loader: u32,
    f: impl FnOnce(&[u8], &[u8], Loader) -> Result<Vec<u8>, Vec<u8>>,
) -> *mut Output {
    let slice = |p: *const u8, n: usize| if n == 0 { &[][..] } else { unsafe { core::slice::from_raw_parts(p, n) } };
    let Some(loader) = Loader::from_u32(loader) else {
        return Box::into_raw(Box::new(Output { status: 2, ptr: core::ptr::null_mut(), len: 0 }));
    };
    let (status, bytes) = match f(slice(path, path_len), slice(src, src_len), loader) {
        Ok(b) => (0, b),
        Err(b) => (1, b),
    };
    let mut bytes = bytes.into_boxed_slice();
    let (ptr, len) = (bytes.as_mut_ptr(), bytes.len());
    core::mem::forget(bytes);
    Box::into_raw(Box::new(Output { status, ptr, len }))
}

/// `scan` (imports and exports as JSON, see there) behind the `transpile_flags_c` ABI.
///
/// # Safety
/// Both input ranges must be readable.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn scan_c(
    path: *const u8,
    path_len: usize,
    src: *const u8,
    src_len: usize,
    loader: u32,
    flags: u32,
) -> *mut Output {
    unsafe { run_with(path, path_len, src, src_len, loader, |path, src, loader| scan(path, src, loader, flags)) }
}

/// `module_kind` (`cjs` or `esm`, see there) behind the `transpile_flags_c` ABI.
///
/// # Safety
/// Both input ranges must be readable.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn module_kind_c(
    path: *const u8,
    path_len: usize,
    src: *const u8,
    src_len: usize,
    loader: u32,
    flags: u32,
) -> *mut Output {
    unsafe { run_with(path, path_len, src, src_len, loader, |path, src, loader| module_kind(path, src, loader, flags)) }
}

/// `scan_imports` (JSON, see there) behind the `transpile_flags_c` ABI.
///
/// # Safety
/// Both input ranges must be readable.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn scan_imports_c(
    path: *const u8,
    path_len: usize,
    src: *const u8,
    src_len: usize,
    loader: u32,
    flags: u32,
) -> *mut Output {
    unsafe { run_with(path, path_len, src, src_len, loader, |path, src, loader| scan_imports(path, src, loader, flags)) }
}

// ── Host resolver ABI (`transpile_resolve_c`) ──
//
// The module imports `env.resolve_specifier(ptr: usize, len: usize, kind: u32) -> usize` (usize = i64 on wasm64).
// `ptr`/`len` is the UTF-8 specifier as written, valid only during the call; `kind` is 2 (static import or
// `export ... from`) or 4 (`import("literal")`), plus 256 for a source phase import (`KIND_SOURCE_PHASE`). With
// `IMPORT_META_GLOB`, from any entry point, `kind` 512 (`KIND_GLOB_ALIAS`) asks where an aliased glob pattern is: the
// input is the importer's directory, a NUL byte and the pattern, the answer the directory, a NUL and the pattern
// relative to it. The host returns 0 to keep it (no alias), or a pointer from this module's
// `alloc(8 + n)` holding `n` as a little-endian u64 followed by `n` bytes of UTF-8 replacement. The transpiler
// copies the bytes and frees the buffer. Memory may grow during `alloc`, so the host must re-view `memory.buffer`.
#[cfg(target_family = "wasm")]
#[link(wasm_import_module = "env")]
unsafe extern "C" {
    #[link_name = "resolve_specifier"]
    fn host_resolve_specifier(ptr: *const u8, len: usize, kind: u32) -> usize;
}
#[cfg(not(target_family = "wasm"))]
unsafe fn host_resolve_specifier(_: *const u8, _: usize, _: u32) -> usize {
    0
}

/// `transpile_flags_c` that rewrites import specifiers through the host's `env.resolve_specifier`.
///
/// # Safety
/// Both input ranges must be readable; the host import must follow the ABI above.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn transpile_resolve_c(
    path: *const u8,
    path_len: usize,
    src: *const u8,
    src_len: usize,
    loader: u32,
    flags: u32,
) -> *mut Output {
    let mut host = |spec: &[u8], kind: u32| host_answer(spec, kind);
    unsafe { run(path, path_len, src, src_len, loader, flags, Some(&mut host)) }
}

/// The host's answer to `env.resolve_specifier(spec, kind)` (see the ABI above), None for 0.
fn host_answer(spec: &[u8], kind: u32) -> Option<Vec<u8>> {
    let p = unsafe { host_resolve_specifier(spec.as_ptr(), spec.len(), kind) };
    if p == 0 {
        return None;
    }
    let n = unsafe { core::ptr::read_unaligned(p as *const u64) } as usize;
    let out = unsafe { core::slice::from_raw_parts((p + 8) as *const u8, n) }.to_vec();
    unsafe { dealloc(p as *mut u8, 8 + n) };
    Some(out)
}

/// Sets the tsconfig JSX options (`Jsx::parse`'s format) for every later call; an empty input resets them.
///
/// # Safety
/// The input range must be readable.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn jsx_c(ptr: *const u8, len: usize) {
    let bytes = if len == 0 { &[][..] } else { unsafe { core::slice::from_raw_parts(ptr, len) } };
    JSX.with(|j| *j.borrow_mut() = Jsx::parse(bytes));
}

/// Sets `Bun.Transpiler`'s define table and export replacements (`runtime::fields`' format) for every later call; an
/// empty input resets them. Returns an `Output`: status 0, or 1 with the define values' parse errors (JSON, as
/// `DIAGNOSTICS_JSON`), which leaves the previous options in place.
///
/// # Safety
/// The input range must be readable.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn options_c(ptr: *const u8, len: usize) -> *mut Output {
    let bytes = if len == 0 { &[][..] } else { unsafe { core::slice::from_raw_parts(ptr, len) } };
    let (status, mut bytes) = match runtime::set(bytes) {
        Ok(()) => (0, Box::<[u8]>::default()),
        Err(log) => (1, format_json(&log).into_boxed_slice()),
    };
    let (ptr, len) = (bytes.as_mut_ptr(), bytes.len());
    core::mem::forget(bytes);
    Box::into_raw(Box::new(Output { status, ptr, len }))
}

/// # Safety
/// `out` must come from `transpile_c`, freed once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn output_free(out: *mut Output) {
    let out = unsafe { Box::from_raw(out) };
    if !out.ptr.is_null() {
        drop(unsafe { Box::from_raw(core::ptr::slice_from_raw_parts_mut(out.ptr, out.len)) });
    }
}
