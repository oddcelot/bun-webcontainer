//! What `Bun.Transpiler` adds to a transpile: its `define` table and `exports` (`options_c`), and the data loaders
//! (`json`, `toml`, `yaml`, …) `transformSync(code, loader)` takes.
//!
//! Bun builds the define table in `bun_bundler` (`options::defines_from_transform_options`, `defines.rs`), which this
//! crate doesn't link; `parse_define` and `define_table` are those functions for the inputs `Bun.Transpiler` gives
//! them (the user's `define` plus the `process.env.NODE_ENV`/`BUN_ENV`/`process.browser` defaults, no env file).

use bun_alloc::Arena;
use bun_ast::{E, ExprData, Ref};
use bun_ast::runtime::{ReplaceableExport, ReplaceableExportMap};
use bun_js_parser::defines::{Define, DefineData, DefineExpr, DefineFlags, parse_global_name, parse_non_json_define_expr};

/// `Bun.Transpiler`'s define table and export replacements, as `options_c` set them.
pub struct Runtime {
    /// The `options_c` input these were built from.
    key: Vec<u8>,
    pub define: Box<Define>,
    pub replace_exports: ReplaceableExportMap,
    /// `process.env.NODE_ENV` is "production" (Bun's `set_production`: the JSX runtime defaults to `jsx`, not `jsxDEV`).
    pub production: bool,
    /// Holds the define and replacement values; declared last so it outlives them.
    _arena: Box<Arena>,
}

thread_local! {
    /// Set by `options_c`; applies to every later call until reset.
    pub static RUNTIME: core::cell::RefCell<Option<Runtime>> = const { core::cell::RefCell::new(None) };
}

/// The current `Runtime`, taken out of `RUNTIME` for one call (so the parser can borrow it for the call's lifetime)
/// and put back on drop.
pub struct Taken(Option<Runtime>);

impl Taken {
    pub fn take() -> Taken {
        Taken(RUNTIME.with(|r| r.borrow_mut().take()))
    }
    pub fn get(&self) -> Option<&Runtime> {
        self.0.as_ref()
    }
}

impl Drop for Taken {
    fn drop(&mut self) {
        let rt = self.0.take();
        RUNTIME.with(|r| *r.borrow_mut() = rt);
    }
}

/// The `options_c` input: records of length-prefixed fields (`u32` little-endian length, then the bytes). Each record
/// is a one-byte tag field and then its fields:
/// - `d` key value: the user's define, as Bun takes it (a JSON value, an identifier path, or else a string)
/// - `D` key value: one of Bun's own defines (`process.env.NODE_ENV`, …), which only `a.b` matches, not `a["b"]`
/// - `B`: the target is Bun, where `window` is not a known global
/// - `e` name: `exports.eliminate`
/// - `r` name value: `exports.replace` with a value (`value_expr`'s format)
/// - `i` name inject value: `exports.replace` with `[inject, value]`
/// - `P`: the environment's `NODE_ENV` is "production"
fn fields(mut bytes: &[u8]) -> Option<Vec<&[u8]>> {
    let mut out = Vec::new();
    while !bytes.is_empty() {
        let n = u32::from_le_bytes(bytes.get(..4)?.try_into().ok()?) as usize;
        out.push(bytes.get(4..4 + n)?);
        bytes = &bytes[4 + n..];
    }
    Some(out)
}

/// Builds `Runtime` from `options_c`'s input (see `fields`), or reuses the current one if the input is the same. An
/// empty input resets it. Err: the define values' parse errors.
pub fn set(bytes: &[u8]) -> Result<(), bun_ast::Log> {
    if bytes.is_empty() {
        RUNTIME.with(|r| *r.borrow_mut() = None);
        return Ok(());
    }
    if RUNTIME.with(|r| r.borrow().as_ref().is_some_and(|r| r.key == bytes)) {
        return Ok(());
    }
    let Some(fields) = fields(bytes) else {
        let log = bun_ast::Log::init();
        log.add_error_fmt(None, bun_ast::Loc::EMPTY, format_args!("malformed Bun.Transpiler options"));
        return Err(log);
    };
    let arena = Box::new(Arena::new());
    let mut ast_alloc = bun_ast::ASTMemoryAllocator::borrowing(&arena);
    let scope = ast_alloc.enter();
    let mut log = bun_ast::Log::init();
    // Sorted, as Bun sorts them, so that of two spellings of one key the same one always wins.
    let mut defines = std::collections::BTreeMap::<&[u8], (&[u8], DefineFlags)>::new();
    let mut target_bun = false;
    let mut replace_exports = ReplaceableExportMap::default();
    let mut production = false;
    let mut it = fields.into_iter();
    let malformed = |log: &mut bun_ast::Log| log.add_error_fmt(None, bun_ast::Loc::EMPTY, format_args!("malformed Bun.Transpiler options"));
    while let Some(tag) = it.next() {
        match tag {
            b"d" | b"D" => {
                let (Some(key), Some(value)) = (it.next(), it.next()) else { malformed(&mut log); break };
                let flags = if tag == b"D" { DefineFlags::ONLY_MATCHES_PLAIN_DOT } else { DefineFlags::empty() };
                defines.insert(key, (value, flags));
            }
            b"B" => target_bun = true,
            b"e" => {
                let Some(name) = it.next() else { malformed(&mut log); break };
                replace_exports.put(name.into(), ReplaceableExport::Delete);
            }
            b"r" => {
                let (Some(name), Some(Some(value))) = (it.next(), it.next().map(|v| value_expr(v, &arena))) else { malformed(&mut log); break };
                replace_exports.put(name.into(), ReplaceableExport::Replace(value));
            }
            b"i" => {
                let (Some(name), Some(inject), Some(Some(value))) = (it.next(), it.next(), it.next().map(|v| value_expr(v, &arena))) else {
                    malformed(&mut log);
                    break;
                };
                replace_exports.put(name.into(), ReplaceableExport::Inject { name: inject.into(), value });
            }
            b"P" => production = true,
            _ => {
                malformed(&mut log);
                break;
            }
        }
    }
    if log.errors.get() > 0 {
        return Err(log);
    }
    let Some(define) = define_table(defines, target_bun, &log, &arena) else {
        return Err(log);
    };
    // As `configure_defines`: an explicit "development" wins over the environment, "production" from either sets it.
    if let Some(DefineData { expr: Some(DefineExpr::Constant(ExprData::EString(s))), .. }) = define.get(&[b"process", b"env", b"NODE_ENV"]) {
        if s.eql_comptime(b"production") {
            production = true;
        } else if s.eql_comptime(b"development") {
            production = false;
        }
    }
    drop(scope);
    drop(ast_alloc);
    RUNTIME.with(|r| *r.borrow_mut() = Some(Runtime { key: bytes.to_vec(), define, replace_exports, production, _arena: arena }));
    Ok(())
}

/// An `exports.replace` value: `s` + UTF-8 (string), `n` + a JS number's text, `b1`/`b0`, `l` (null), `u` (undefined).
fn value_expr(v: &[u8], arena: &Arena) -> Option<bun_ast::Expr> {
    let loc = bun_ast::Loc::EMPTY;
    let data = match *v.first()? {
        b's' => return Some(bun_ast::Expr::allocate(arena, E::EString::init(arena.alloc_slice_copy(&v[1..])), loc)),
        b'n' => ExprData::ENumber(E::Number::new(core::str::from_utf8(&v[1..]).ok()?.parse().ok()?)),
        b'b' => ExprData::EBoolean(E::Boolean { value: v.get(1) == Some(&b'1') }),
        b'l' => ExprData::ENull(E::Null {}),
        b'u' => ExprData::EUndefined(E::Undefined {}),
        _ => return None,
    };
    Some(bun_ast::Expr { data, loc })
}

/// `parse_define_expr` (bun_bundler `defines.rs`): text that is neither JavaScript nor JSON is a string. The nodes live
/// in `arena`. None after logging an error.
fn parse_define_expr(text: &[u8], log: &bun_ast::Log, arena: &Arena) -> Option<DefineData> {
    match text {
        b"true" | b"false" => return Some(DefineData::init_boolean(text == b"true")),
        _ => {}
    }
    if let Some(expr) = parse_non_json_define_expr(text, arena) {
        return Some(DefineData::init(expr));
    }
    bun_ast::Expr::data_store_create();
    bun_ast::Stmt::data_store_create();
    let source = bun_ast::Source {
        contents: std::borrow::Cow::Borrowed(arena.alloc_slice_copy(text)),
        path: bun_paths::fs::Path::init_with_namespace(b"defines.json", b"internal"),
        ..Default::default()
    };
    let expr = bun_parsers::json_parser::parse_env_json(&source, log, arena).ok()?;
    let mut expr = bun_parsers::json_parser::clone_out_of_store(&expr, &source, log, arena).ok()?;
    clear_locs(&mut expr);
    Some(match expr.data.tag().is_primitive_literal() {
        true => DefineData::init_constant(expr.data),
        false => DefineData::init(DefineExpr::Injected(expr.data)),
    })
}

/// The positions are in the text of the define, and the printer takes them for ones in the file (`defines.rs`).
fn clear_locs(expr: &mut bun_ast::Expr) {
    expr.loc = bun_ast::Loc::EMPTY;
    match expr.data {
        ExprData::EObject(mut object) => {
            object.close_brace_loc = bun_ast::Loc::EMPTY;
            for property in object.properties.iter_mut() {
                if let Some(key) = &mut property.key {
                    clear_locs(key);
                }
                if let Some(value) = &mut property.value {
                    clear_locs(value);
                }
            }
        }
        ExprData::EArray(mut array) => {
            array.close_bracket_loc = bun_ast::Loc::EMPTY;
            array.items.iter_mut().for_each(clear_locs);
        }
        _ => {}
    }
}

/// `defines_from_transform_options` (bun_bundler `options.rs`) for what `Bun.Transpiler` gives it: no environment
/// file and no `drop`. Calls to the to-string-safe globals aren't unwrapped (`omit_unused_global_calls` needs
/// `minify_syntax` and DCE, which `Bun.Transpiler` passes as false: its `BundleOptions` have `minify_syntax` unset when
/// the define table is built). None after logging an error.
fn define_table(user: std::collections::BTreeMap<&[u8], (&[u8], DefineFlags)>, target_bun: bool, log: &bun_ast::Log, arena: &Arena) -> Option<Box<Define>> {
    let mut define = Define::with_pure_globals(false);
    if target_bun {
        // Not a known global here: reading it throws
        define.insert(&[b"window"], DefineData::default());
    }
    for (key, (value, flags)) in user {
        let data = DefineData { flags, ..parse_define_expr(value, log, arena)? };
        // Bun logs a key that isn't a name or a property chain; `Bun.Transpiler` goes on without it.
        if let Some(parts) = parse_global_name(key) {
            define.insert(&parts.iter().map(|part| &**part).collect::<Vec<_>>(), data);
        }
    }
    Some(define)
}

/// Bun's data loaders (`Bun.Transpiler#transformSync(code, loader)`), by `transpile_flags_c` loader number.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Data {
    Json,
    Jsonc,
    Json5,
    Toml,
    Yaml,
    Xml,
    Text,
    /// Markdown, rendered to HTML (`parse_md_loader`).
    Md,
}

/// The module `bundler/transpiler.rs` (`parse_data_loader`, `parse_text_loader`) makes of a data file: `export default`
/// the value, and for an object also a `var` and named export per string key (not "default"). None after logging an
/// error.
pub fn data_ast<'a>(loader: Data, source: &'a bun_ast::Source<'a>, log: &mut bun_ast::Log, arena: &'a Arena) -> Option<bun_ast::Ast<'a>> {
    use bun_parsers as p;
    let export_default = |expr: bun_ast::Expr| {
        bun_ast::Stmt::alloc(
            bun_ast::S::ExportDefault {
                value: bun_ast::StmtOrExpr::Expr(expr),
                default_name: bun_ast::LocRef { loc: bun_ast::Loc::default(), ref_: Ref::NONE },
            },
            bun_ast::Loc { start: 0 },
        )
    };
    let part = |stmts: &[bun_ast::Stmt]| -> Box<[bun_ast::Part]> {
        Box::new([bun_ast::Part { stmts: bun_ast::StoreSlice::new_mut(arena.alloc_slice_copy(stmts)), ..Default::default() }])
    };
    let mut expr = match loader {
        Data::Text => {
            let expr = bun_ast::Expr::init(E::EString::init(&source.contents), bun_ast::Loc::EMPTY);
            return Some(bun_ast::Ast::from_parts(part(&[export_default(expr)]), arena));
        }
        Data::Md => {
            let Ok(html) = bun_md::root::render_to_html(&source.contents) else {
                let _ = log.add_error_fmt(None, bun_ast::Loc::EMPTY, format_args!("Failed to render markdown to HTML"));
                return None;
            };
            let expr = bun_ast::Expr::init(E::EString::init(arena.alloc_slice_copy(&html)), bun_ast::Loc::EMPTY);
            return Some(bun_ast::Ast::from_parts(part(&[export_default(expr)]), arena));
        }
        Data::Json => p::json::parse_json_into_arena(source, log, arena).ok()?,
        Data::Jsonc => p::json::parse_jsonc_into_arena(source, log, arena).ok()?,
        Data::Json5 => p::json5::JSON5Parser::parse(source, log, arena).ok()?,
        Data::Toml => p::toml::TOML::parse(source, log, arena, false).ok()?,
        Data::Yaml => p::yaml::YAML::parse(source, log, arena, p::yaml::CyclicAliases::Reject).ok()?,
        Data::Xml => {
            let options = p::xml::Options { compact: true, encoding: p::xml::InputEncoding::File };
            p::xml::XML::parse(source, log, arena, options).ok()?
        }
    };
    if matches!(expr.data, ExprData::EObjectJSON(_) | ExprData::EArrayJSON(_)) {
        expr = p::json::materialize(&expr, source, log, arena).ok()?;
    }

    let mut symbols: Vec<bun_ast::Symbol<'a>> = Vec::new();
    let mut parts = None;
    if let Some(obj) = expr.data.e_object_mut() {
        let properties: &mut [bun_ast::G::Property] = &mut obj.properties[..];
        let n = properties.len();
        let mut decls: Vec<bun_ast::G::Decl> = Vec::with_capacity(n);
        let export_clauses = arena.alloc_slice_fill_default::<bun_ast::ClauseItem>(n);
        let mut seen: std::collections::HashMap<Vec<u8>, usize> = Default::default();
        for prop in properties.iter_mut() {
            let key = prop.key.as_mut().unwrap();
            let key_loc = key.loc;
            // No named exports for YAML or JSON5 keys that aren't strings.
            let Some(key_string) = key.data.e_string_mut() else { continue };
            let name: &[u8] = key_string.slice(arena);
            if name == b"default" {
                continue;
            }
            let value = prop.value.expect("a property of a data file has a value");
            if let Some(&i) = seen.get(name) {
                decls[i].value = Some(value);
                continue;
            }
            let count = decls.len();
            seen.insert(name.to_vec(), count);
            let identifier = bun_core::MutableString::ensure_valid_identifier(name);
            symbols.push(bun_ast::Symbol { original_name: arena.alloc_slice_copy(&identifier), ..Default::default() });
            let ref_ = Ref::new(count as u32, 0, bun_ast::RefTag::AllocatedName);
            decls.push(bun_ast::G::Decl { binding: bun_ast::Binding::alloc(arena, bun_ast::b::Identifier { r#ref: ref_ }, key_loc), value: Some(value) });
            export_clauses[count] = bun_ast::ClauseItem {
                name: bun_ast::LocRef { ref_, loc: key_loc },
                alias: bun_ast::StoreStr::new(name),
                alias_loc: key_loc,
                ..Default::default()
            };
            prop.value = Some(bun_ast::Expr::init_identifier(ref_, value.loc));
        }
        // `print_decls` aborts on a `var` with no declarations (`{"default": 1}`).
        let count = decls.len();
        if count > 0 {
            let local = bun_ast::Stmt::alloc(
                bun_ast::S::Local { decls: bun_alloc::AstAlloc::vec_from_iter(decls), kind: bun_ast::S::Kind::KVar, ..Default::default() },
                bun_ast::Loc { start: 0 },
            );
            let clause = bun_ast::Stmt::alloc(
                bun_ast::S::ExportClause { items: bun_ast::StoreSlice::new_mut(&mut export_clauses[..count]), is_single_line: false },
                bun_ast::Loc { start: 0 },
            );
            parts = Some(part(&[local, clause, export_default(expr)]));
        }
    }
    let mut ast = bun_ast::Ast::from_parts(parts.unwrap_or_else(|| part(&[export_default(expr)])), arena);
    ast.symbols = bun_alloc::vec_from_iter_in(symbols, arena);
    Some(ast)
}
