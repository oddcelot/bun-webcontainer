//! A CSS module that code imports at run time (target bun): what Bun 1.5's runtime gives it, the class names
//! `Bun.build` would (`composes` included), from `bun_bundler::css_module_graph::load_exports`. The names hash the
//! path relative to `cwd`, as native's do relative to its working directory.
//!
//! Config JSON: `{cwd, path}` (`path` absolute). Result JSON: `{exports: [[name, classes], ..]}` in the file's order,
//! or `{error}`.

use bun_bundler::css_module_graph::{self, Failure, Host};
use bun_bundler::transpiler::Transpiler;
use bun_options_types::schema::api;
use serde_json::{Value, json};

struct VfsHost(&'static mut Transpiler<'static>);

impl Host for VfsHost {
    fn transpiler(&mut self) -> &mut Transpiler<'static> {
        self.0
    }
}

pub fn css_module(config: &str) -> String {
    let cfg: Value = match serde_json::from_str(config) {
        Ok(v) => v,
        Err(e) => return json!({"error": format!("bad config: {e}")}).to_string(),
    };
    let cwd = cfg.get("cwd").and_then(Value::as_str).unwrap_or("/");
    let Some(path) = cfg.get("path").and_then(Value::as_str) else {
        return json!({"error": "no path"}).to_string();
    };
    // `Transpiler<'static>` borrows both; an instance serves one module.
    let log: &'static bun_ast::Log = Box::leak(Box::new(bun_ast::Log::init()));
    let arena: &'static bun_alloc::Arena = Box::leak(Box::new(bun_alloc::Arena::new()));
    let mut args = api::TransformOptions::default();
    args.absolute_working_dir = Some(cwd.as_bytes().into());
    args.target = Some(api::Target::bun);
    let t = match Transpiler::init(arena, log, args, None) {
        Ok(t) => arena.alloc(t),
        Err(e) => return json!({"error": format!("{e}")}).to_string(),
    };
    let first_error = || {
        log.msgs.with_taken(|msgs| msgs.first().map(|m| String::from_utf8_lossy(&m.data.text).into_owned()))
    };
    let Some(contents) = css_module_graph::read(path.as_bytes(), log) else {
        return json!({"error": first_error().unwrap_or_else(|| format!("Could not read \"{path}\""))}).to_string();
    };
    match css_module_graph::load_exports(&mut VfsHost(t), path.as_bytes(), bun_ast::Loader::Css, &contents) {
        Ok(exports) => {
            let pairs: Vec<Value> = exports
                .iter()
                .map(|(name, classes)| json!([String::from_utf8_lossy(name), String::from_utf8_lossy(classes)]))
                .collect();
            json!({"exports": pairs}).to_string()
        }
        Err(Failure::StackOverflow) => json!({"error": "Maximum call stack size exceeded."}).to_string(),
        Err(Failure::Path(e)) => json!({"error": format!("{e}")}).to_string(),
    }
}
