//! `Bun.build` plugins: the `JSBundlerPlugin__wasm*` hooks bun's bundler calls on wasm (bun patch
//! `bundler: plugin hooks over byte slices, inline on wasm`), answered by the host through `bun_plugin.*`
//! imports (apps/playground/src/worker/buildPlugins.ts). See NOTES.md for the design.
//!
//! The host matches the filters (`any_matches`, synchronous) and runs the `onResolve` / `onLoad`
//! chains (`resolve` / `load`). Those two may suspend the module (JSPI: the host wraps them in
//! `WebAssembly.Suspending` and `bundle_c` in `WebAssembly.promising`) while an async hook runs.
//! They return the answer's length; `take` then copies it into memory allocated here.
//!
//! Answer layout: byte 0 is 0 (no match), 1 (an answer) or 2 (the hook threw; the rest is the message). After a 0
//! or a 1: a u32 (LE) length, a JSON header that long, then (`load`'s answer) the contents. Every header can carry the
//! `messages` the callbacks returned (`errors` / `warnings`, see `messages`).
//! `resolve`'s header: `{path, namespace, suffix, external, sideEffects, pluginData}`.
//! `load`'s header: `{loader (bun_ast::Loader's discriminant), resolveDir, pluginData, readsAttributes}`.
//! `pluginData` is the host's index of the value (see `bun_resolver::PluginData`), passed back with the requests it is for.

use bun_bundler::bundle_v2::api::JSBundler::{Load, LoadSuccess, LoadValue, Plugin, Resolve, ResolveSuccess, ResolveValue};
use serde_json::{Value, json};

#[link(wasm_import_module = "bun_plugin")]
unsafe extern "C" {
    #[link_name = "any_matches"]
    fn host_any_matches(on_load: u32, namespace: *const u8, namespace_len: usize, path: *const u8, path_len: usize) -> u32;
    /// `args`: the request's JSON (`{namespace, path, importer, resolveDir, kind, with, pluginData}`).
    #[link_name = "resolve"]
    fn host_resolve(args: *const u8, args_len: usize) -> usize;
    /// `args`: `{namespace, path, loader, side, suffix, with, hidesType, pluginData}`.
    #[link_name = "load"]
    fn host_load(args: *const u8, args_len: usize) -> usize;
    #[link_name = "take"]
    fn host_take(dst: *mut u8);
}

/// The plugin handle the bundler carries: the hooks ignore it (the host holds the plugins).
static HANDLE: u8 = 0;

/// Turns the bundler's plugin calls on for the next bundle (or off).
pub fn enable(on: bool) {
    let p = if on { (&raw const HANDLE).cast::<Plugin>().cast_mut() } else { core::ptr::null_mut() };
    bun_bundler::bundle_v2::WASM_PLUGINS.store(p, core::sync::atomic::Ordering::Relaxed);
}

/// The plugins of this bundle, if it has any.
pub fn handle() -> Option<&'static Plugin> {
    // SAFETY: `enable` stores null or the address of `HANDLE`, which the hooks never read through.
    unsafe { bun_bundler::bundle_v2::WASM_PLUGINS.load(core::sync::atomic::Ordering::Relaxed).as_ref() }
}

fn take(len: usize) -> Vec<u8> {
    let mut v = vec![0u8; len];
    if len != 0 {
        // SAFETY: `v` has room for the `len` bytes the host announced.
        unsafe { host_take(v.as_mut_ptr()) };
    }
    v
}

/// A hook threw: the message, at the file (importer or path), as Bun's `msg_from_js` builds it.
fn error(file: &[u8], text: &[u8]) -> bun_ast::Msg {
    bun_ast::Msg {
        data: bun_ast::Data {
            text: std::borrow::Cow::Owned(text.to_vec()),
            location: Some(bun_ast::Location { file: Box::from(file), line: 0, column: 0, ..Default::default() }),
        },
        ..Default::default()
    }
}

fn text(v: &Value, key: &str) -> Vec<u8> {
    v.get(key).and_then(Value::as_str).unwrap_or_default().as_bytes().to_vec()
}

/// A message or note as `bundler_plugin.rs` `data` reads one (esbuild's: columns from 0, Bun's from 1).
fn data(m: &Value, file: &[u8]) -> bun_ast::Data {
    let location = m.get("location").filter(|l| l.is_object()).map(|l| {
        let line_text = text(l, "lineText");
        let mut column = l.get("column").and_then(Value::as_f64).unwrap_or(0.0).max(0.0);
        if !line_text.is_empty() {
            column = column.min(line_text.len() as f64);
        }
        let mut file_of = text(l, "file");
        if file_of.is_empty() {
            file_of = file.to_vec();
        }
        bun_ast::Location {
            file: file_of.into(),
            namespace: text(l, "namespace").into(),
            line_text: Some(line_text.into()),
            length: l.get("length").and_then(Value::as_f64).unwrap_or(0.0) as u32 as usize,
            offset: 0,
            line: l.get("line").and_then(Value::as_f64).unwrap_or(0.0).clamp(0.0, 1e9) as i32,
            column: (column + 1.0) as i32,
        }
    });
    let location = location.or_else(|| (!file.is_empty()).then(|| bun_ast::Location { file: file.into(), ..Default::default() }));
    bun_ast::Data { text: std::borrow::Cow::Owned(text(m, "text")), location }
}

/// The `errors` and `warnings` the callbacks returned (`messages: [{error, text, location, notes}]`), warnings first as
/// `bundler_plugin.rs` `to_log` adds them. `file`: a load's path, the file of a message without one.
fn messages(header: &Value, file: &[u8]) -> Vec<bun_ast::Msg> {
    let list = header.get("messages").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    let of = |error: bool| {
        list.iter().filter(move |m| m.get("error").and_then(Value::as_bool) == Some(error)).map(move |m| bun_ast::Msg {
            kind: if error { bun_ast::Kind::Err } else { bun_ast::Kind::Warn },
            data: data(m, file),
            notes: m.get("notes").and_then(Value::as_array).map(|n| n.iter().map(|n| data(n, b"")).collect()).unwrap_or_default(),
            ..Default::default()
        })
    };
    of(false).chain(of(true)).collect()
}

/// Splits an answer into its status, its header and the rest.
fn parse(answer: &[u8]) -> (u8, Value, &[u8]) {
    let status = answer.first().copied().unwrap_or(0);
    if status == 2 || answer.len() < 5 {
        return (status, Value::Null, answer.get(1..).unwrap_or_default());
    }
    let n = u32::from_le_bytes(answer[1..5].try_into().unwrap()) as usize;
    let header = answer.get(5..5 + n).and_then(|h| serde_json::from_slice(h).ok()).unwrap_or(Value::Null);
    (status, header, answer.get(5 + n..).unwrap_or_default())
}

fn plugin_data(header: &Value) -> Option<bun_resolver::PluginData> {
    header.get("pluginData").and_then(Value::as_u64).map(|i| bun_resolver::PluginData(i as u32))
}

fn with_json(with: &[(Vec<u8>, Vec<u8>)]) -> Value {
    Value::Object(with.iter().map(|(k, v)| (String::from_utf8_lossy(k).into_owned(), String::from_utf8_lossy(v).into_owned().into())).collect())
}

fn ask(f: unsafe extern "C" fn(*const u8, usize) -> usize, args: &Value) -> Vec<u8> {
    let args = args.to_string();
    // SAFETY: `args` is live for the call; the host only reads it.
    take(unsafe { f(args.as_ptr(), args.len()) })
}

/// # Safety
/// The slices are valid for the call (bun's bundler passes live slices).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn JSBundlerPlugin__wasmAnyLoadMatches(
    _this: &Plugin,
    namespace: *const u8,
    namespace_len: usize,
    path: *const u8,
    path_len: usize,
) -> bool {
    unsafe { host_any_matches(1, namespace, namespace_len, path, path_len) != 0 }
}

/// # Safety
/// As `JSBundlerPlugin__wasmAnyLoadMatches`. A filter's namespace is the importer's for `onResolve`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn JSBundlerPlugin__wasmAnyResolveMatches(
    _this: &Plugin,
    importer_namespace: *const u8,
    importer_namespace_len: usize,
    path: *const u8,
    path_len: usize,
) -> bool {
    unsafe { host_any_matches(0, importer_namespace, importer_namespace_len, path, path_len) != 0 }
}

fn utf8<'a>(p: *const u8, n: usize) -> std::borrow::Cow<'a, str> {
    // SAFETY: the bundler passes live slices for the call.
    String::from_utf8_lossy(if n == 0 { &[] } else { unsafe { core::slice::from_raw_parts(p, n) } })
}

/// # Safety
/// As `JSBundlerPlugin__wasmAnyLoadMatches`; `request` is the bundler's `Box<Resolve>`, handed over
/// for its one answer.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn JSBundlerPlugin__wasmMatchOnResolve(
    _this: &Plugin,
    namespace: *const u8,
    namespace_len: usize,
    path: *const u8,
    path_len: usize,
    importer: *const u8,
    importer_len: usize,
    resolve_dir: *const u8,
    resolve_dir_len: usize,
    request: *mut core::ffi::c_void,
    kind: *const u8,
    kind_len: usize,
) {
    // SAFETY: the bundler's `Box::into_raw`; this takes it back once.
    let mut resolve = unsafe { Box::from_raw(request.cast::<Resolve>()) };
    // SAFETY: `bv2` outlives every request of its pass.
    let bv2 = unsafe { &*resolve.bv2 };
    let record = &resolve.import_record;
    let args = json!({
        "namespace": utf8(namespace, namespace_len),
        "path": utf8(path, path_len),
        "importer": utf8(importer, importer_len),
        "resolveDir": utf8(resolve_dir, resolve_dir_len),
        "kind": utf8(kind, kind_len),
        "with": with_json(&record.with),
        "pluginData": resolve.plugin_data(&bv2.plugin_data).map(|d| d.0),
    });
    let answer = ask(host_resolve, &args);
    let (status, header, rest) = parse(&answer);
    resolve.messages = messages(&header, b"");
    resolve.value = match status {
        1 => {
            resolve.returned_data = plugin_data(&header);
            ResolveValue::Success(ResolveSuccess {
                external: header.get("external").and_then(Value::as_bool).unwrap_or(false),
                path: text(&header, "path").into(),
                namespace: text(&header, "namespace").into(),
                suffix: text(&header, "suffix").into(),
                is_side_effect_free: header.get("sideEffects").and_then(Value::as_bool) == Some(false),
            })
        }
        2 => ResolveValue::Err(error(resolve.import_record.source_file, rest)),
        _ => ResolveValue::NoMatch,
    };
    bv2.on_resolve_async(resolve);
}

/// # Safety
/// As `JSBundlerPlugin__wasmMatchOnResolve`, for a `Box<Load>`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn JSBundlerPlugin__wasmMatchOnLoad(
    _this: &Plugin,
    namespace: *const u8,
    namespace_len: usize,
    path: *const u8,
    path_len: usize,
    request: *mut core::ffi::c_void,
    default_loader: u8,
    graph: u8,
) {
    // SAFETY: as `JSBundlerPlugin__wasmMatchOnResolve`.
    let mut load = unsafe { Box::from_raw(request.cast::<Load>()) };
    let with = load.owner.with();
    let hides_type = with
        .as_ref()
        .and_then(|w| w.iter().find(|(k, _)| k == b"type"))
        .is_some_and(|(_, v)| load.is_redundant_type(v));
    let args = json!({
        "namespace": utf8(namespace, namespace_len),
        "path": utf8(path, path_len),
        "loader": default_loader,
        // `bake_types::Graph`: 0 is the client.
        "side": if graph != 0 { "server" } else { "client" },
        "suffix": String::from_utf8_lossy(load.owner.path().ignored_suffix()),
        "with": with.as_deref().map(with_json),
        "hidesType": hides_type,
        "pluginData": load.plugin_data().map(|d| d.0),
    });
    let answer = ask(host_load, &args);
    let (status, header, rest) = parse(&answer);
    let file = load.owner.path().text.to_vec();
    load.messages = messages(&header, &file);
    load.reads_attributes = header.get("readsAttributes").and_then(Value::as_bool).unwrap_or(false);
    load.value = match status {
        1 => {
            load.returned_data = plugin_data(&header);
            let id = header.get("loader").and_then(Value::as_u64).unwrap_or(u64::MAX);
            match u8::try_from(id).ok().and_then(loader) {
                Some(loader) => LoadValue::Success(LoadSuccess { loader, source_code: Box::from(rest), resolve_dir: text(&header, "resolveDir").into() }),
                None => LoadValue::Err(error(&file, format!("Loader {id} is not supported.").as_bytes())),
            }
        }
        2 => LoadValue::Err(error(&file, rest)),
        _ => LoadValue::NoMatch,
    };
    // SAFETY: as `JSBundlerPlugin__wasmMatchOnResolve`.
    let bv2 = unsafe { &*load.bv2 };
    bv2.on_load_async(load);
}

fn loader(id: u8) -> Option<bun_ast::Loader> {
    use bun_ast::Loader::*;
    Some(match id {
        0 => Jsx,
        1 => Js,
        2 => Ts,
        3 => Tsx,
        4 => Css,
        5 => File,
        6 => Json,
        7 => Jsonc,
        8 => Toml,
        9 => Wasm,
        10 => Napi,
        11 => Base64,
        12 => Dataurl,
        13 => Text,
        14 => Bunsh,
        15 => Sqlite,
        16 => SqliteEmbedded,
        17 => Html,
        18 => Yaml,
        19 => Json5,
        20 => Md,
        21 => Xml,
        22 => Binary,
        23 => Empty,
        24 => Copy,
        25 => LocalCss,
        26 => GlobalCss,
        _ => return None,
    })
}

// `.defer()` is refused by the host (one request runs at a time), so there is never a batch to drain.
#[unsafe(no_mangle)]
pub extern "C" fn JSBundlerPlugin__drainDeferred(_this: &Plugin, _rejected: bool) {}

// No native (`onBeforeParse`) plugins in the browser.
#[unsafe(no_mangle)]
pub extern "C" fn JSBundlerPlugin__hasOnBeforeParsePlugins(_this: &Plugin) -> i32 {
    0
}

// Only bake freezes filters; the host's are fixed once `setup` has run.
#[unsafe(no_mangle)]
pub extern "C" fn JSBundlerPlugin__freezeFilters(_this: &Plugin) {}
