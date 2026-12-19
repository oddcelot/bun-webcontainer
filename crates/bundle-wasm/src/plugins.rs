//! `Bun.build` plugins: the `JSBundlerPlugin__wasm*` hooks bun's bundler calls on wasm (bun patch
//! `bundler: plugin hooks over byte slices, inline on wasm`), answered by the host through `bun_plugin.*`
//! imports (apps/playground/src/worker/buildPlugins.ts). See NOTES.md for the design.
//!
//! The host matches the filters (`any_matches`, synchronous) and runs the `onResolve` / `onLoad`
//! chains (`resolve` / `load`). Those two may suspend the module (JSPI: the host wraps them in
//! `WebAssembly.Suspending` and `bundle_c` in `WebAssembly.promising`) while an async hook runs.
//! They return the answer's length; `take` then copies it into memory allocated here.
//!
//! Answer layout: byte 0 is 0 (no match), 1 (an answer) or 2 (the hook threw; the rest is the message).
//! `resolve`'s answer: byte 1 `external`, a u32 (LE) path length, the path, then the namespace.
//! `load`'s answer: byte 1 the loader (`bun_ast::Loader`'s discriminant), then the contents.

use bun_bundler::bundle_v2::api::JSBundler::{Load, LoadSuccess, LoadValue, Plugin, Resolve, ResolveSuccess, ResolveValue};

#[link(wasm_import_module = "bun_plugin")]
unsafe extern "C" {
    #[link_name = "any_matches"]
    fn host_any_matches(on_load: u32, namespace: *const u8, namespace_len: usize, path: *const u8, path_len: usize) -> u32;
    #[link_name = "resolve"]
    fn host_resolve(
        namespace: *const u8,
        namespace_len: usize,
        path: *const u8,
        path_len: usize,
        importer: *const u8,
        importer_len: usize,
        kind: *const u8,
        kind_len: usize,
    ) -> usize;
    #[link_name = "load"]
    fn host_load(namespace: *const u8, namespace_len: usize, path: *const u8, path_len: usize, default_loader: u32, server_side: u32) -> usize;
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
    _resolve_dir: *const u8,
    _resolve_dir_len: usize,
    request: *mut core::ffi::c_void,
    kind: *const u8,
    kind_len: usize,
) {
    let len = unsafe { host_resolve(namespace, namespace_len, path, path_len, importer, importer_len, kind, kind_len) };
    let answer = take(len);
    // SAFETY: the bundler's `Box::into_raw`; this takes it back once.
    let mut resolve = unsafe { Box::from_raw(request.cast::<Resolve>()) };
    resolve.value = match answer.first() {
        Some(1) if answer.len() >= 6 => {
            let n = u32::from_le_bytes(answer[2..6].try_into().unwrap()) as usize;
            ResolveValue::Success(ResolveSuccess {
                external: answer[1] != 0,
                path: Box::from(&answer[6..6 + n]),
                namespace: Box::from(&answer[6 + n..]),
                suffix: Box::default(),
                is_side_effect_free: false,
            })
        }
        Some(2) => ResolveValue::Err(error(resolve.import_record.source_file, &answer[1..])),
        _ => ResolveValue::NoMatch,
    };
    // SAFETY: `bv2` outlives every request of its pass.
    let bv2 = unsafe { &*resolve.bv2 };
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
    // `bake_types::Graph`: 0 is the client.
    let server_side = (graph != 0) as u32;
    let len = unsafe { host_load(namespace, namespace_len, path, path_len, default_loader as u32, server_side) };
    let answer = take(len);
    // SAFETY: as `JSBundlerPlugin__wasmMatchOnResolve`.
    let mut load = unsafe { Box::from_raw(request.cast::<Load>()) };
    let file = load.owner.path().text.to_vec();
    load.value = match answer.first() {
        Some(1) if answer.len() >= 2 => match loader(answer[1]) {
            Some(loader) => LoadValue::Success(LoadSuccess { loader, source_code: Box::from(&answer[2..]), ..Default::default() }),
            None => LoadValue::Err(error(&file, format!("Loader {} is not supported.", answer[1]).as_bytes())),
        },
        Some(2) => LoadValue::Err(error(&file, &answer[1..])),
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
