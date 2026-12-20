//! `bun lint` (`bun_lint_driver::run`) behind a pointer+length C ABI, over the host's file system: the `bun_sys.*`
//! imports, which the playground serves from its VFS. What bun/src/runtime/cli/lint_command.rs does, without the parts
//! that need the rest of Bun:
//!
//! - one thread;
//! - no JavaScript: a config written in JavaScript (`eslint.config.js`, `oxlint.config.ts`) and JavaScript plugins fail
//!   to load, with the driver's own error;
//! - no git: `--staged` and `--changed` fail as they do where git isn't installed;
//! - `--help` is the host's (it prints through `bun_core::Output`, which goes nowhere here).
//!
//! The configs that are data work as in Bun: `.oxlintrc.json`, `.eslintrc.json` (and `.eslintrc.yaml`, `package.json`'s
//! `eslintConfig`), `bunfig.toml`'s `[lint]` (and its `[fmt]`, for the formatting rule), and none at all. Rules that
//! need types get TypeScript's libraries from check-wasm's bundle.

#[path = "../../check-wasm/src/libs.rs"]
mod libs;
#[path = "../../fmt-wasm/src/native.rs"]
mod native;
mod wtf;

use bun_lint_driver::bunfig::{self, BunfigOrigin};
use bun_lint_driver::cli::{Options, UsageError};
use bun_lint_driver::git;
use bun_lint_driver::js_plugin::{Engine, Vm, Work};
use bun_lint_driver::{Environment, Outcome, Script, Stream};

/// No JavaScript here: a config written in JavaScript or a JavaScript plugin fails to load.
struct NoEngine;

const NO_JAVASCRIPT: &[u8] =
    b"JavaScript configs and plugins can't run here; configs in .oxlintrc.json, .eslintrc.json or bunfig.toml's [lint] work.";

impl Engine for NoEngine {
    fn thread_has_realm(&self) -> bool {
        false
    }
    fn with_vm_here(&self, _size: usize, _then: &mut dyn FnMut(&mut dyn Vm)) -> Result<(), Vec<u8>> {
        Err(NO_JAVASCRIPT.to_vec())
    }
    fn with_vm(&self, _size: usize, _then: &mut (dyn FnMut(&mut dyn Vm) + Send)) -> Result<(), Vec<u8>> {
        Err(NO_JAVASCRIPT.to_vec())
    }
    fn work_off(&self, _work: &dyn Work, _meanwhile: &mut dyn FnMut()) -> Result<(), Vec<u8>> {
        Err(NO_JAVASCRIPT.to_vec())
    }
    fn realms_that_fit(&self) -> usize {
        0
    }
    fn busy(&self) -> usize {
        0
    }
}

/// `dir` and the directories above it, nearest first: `/a/b`, `/a`, `/`.
fn ancestors(dir: &[u8]) -> impl Iterator<Item = &[u8]> {
    let mut next = Some(dir);
    std::iter::from_fn(move || {
        let here = next?;
        next = match here.iter().rposition(|&b| b == b'/') {
            _ if here == b"/" => None,
            Some(0) => Some(b"/"),
            Some(i) => Some(&here[..i]),
            None => None,
        };
        Some(here)
    })
}

/// The parsed `bunfig.toml` of `dir`, if it has one, to `read`. `shown`: its path from the working directory, which
/// errors name. `Err`: what `bun lint` prints for a file it can't use (a code frame and the error), as
/// bunfig/arguments.rs `report_bunfig_load_failure_as` prints the log.
fn with_bunfig<T>(
    dir: &[u8],
    shown: &[u8],
    colors: bool,
    read: impl FnOnce(&bun_ast::Expr) -> Result<T, bunfig::BunfigError>,
) -> Result<Option<T>, Vec<u8>> {
    use bun_sys::{Fd, File, O};
    let path = [dir, if dir.ends_with(b"/") { b"" } else { b"/" }, b"bunfig.toml"].concat();
    let Ok(text) = File::openat(Fd::cwd(), &path, O::RDONLY, 0).and_then(|file| file.read_to_end()) else {
        return Ok(None);
    };
    bun_ast::initialize_store();
    let bump = bun_alloc::Arena::borrowing_default();
    let source = bun_ast::Source::init_path_string(shown, &text);
    let mut log = bun_ast::Log::init();
    let parsed = match bun_parsers::toml::TOML::parse(&source, &mut log, &bump, true) {
        Err(_) if !log.has_any() => {
            let options = bun_ast::ErrorOpts { source: Some(&source), redact_sensitive_information: true, ..Default::default() };
            log.add_error_opts(b"Failed to parse", options);
            None
        }
        Err(_) => None,
        Ok(file) => match read(&file) {
            Ok(it) => Some(it),
            Err(error) => {
                let message = String::from_utf8_lossy(&error.message);
                let options = bun_ast::ErrorOpts { source: Some(&source), loc: error.at, redact_sensitive_information: true, ..Default::default() };
                log.add_error_fmt_opts(format_args!("{message}"), options);
                None
            }
        },
    };
    match parsed {
        Some(it) => Ok(Some(it)),
        None => {
            use std::sync::atomic::Ordering;
            bun_core::output::ENABLE_ANSI_COLORS_STDERR.store(colors, Ordering::Relaxed);
            let mut printed = String::new();
            let _ = log.print(&mut printed);
            Err(printed.into_bytes())
        }
    }
}

/// `bunfig.toml`'s `[lint]` (and `[fmt]`, for the rule that compares a file with `bun fmt`'s output) as defaults for
/// the command line: the working directory's file, then those above it for as long as one is wanted, as
/// lint_command.rs `read_bunfigs` does. `Err`: what to print for a file that can't be used.
fn bunfig_defaults(cwd: &[u8], options: &Options, colors: bool) -> Result<Option<Options>, Vec<u8>> {
    let (mut defaults, mut format_defaults) = (None, None);
    let mut shown = b"bunfig.toml".to_vec();
    for (i, dir) in ancestors(cwd).enumerate() {
        if i > 0 {
            shown.splice(0..0, *b"../");
        }
        let read = |file: &bun_ast::Expr| -> Result<bool, bunfig::BunfigError> {
            if defaults.is_none() {
                defaults = bunfig::lint(file)?.map(|it| it.from_bunfig_at(&shown, BunfigOrigin::Lookup, cwd));
            }
            if format_defaults.is_none() {
                format_defaults = bunfig::format(file)?.map(|it| it.from_bunfig_at(&shown, BunfigOrigin::Lookup));
            }
            // Whether to go on to the file above (`Above` in lint_command.rs).
            Ok(match (&defaults, &format_defaults) {
                (Some(_), Some(_)) => false,
                (Some(it), None) => it.mentions_format_rule() || options.mentions_format_rule(),
                (None, _) => true,
            })
        };
        match with_bunfig(dir, &shown.clone(), colors, read)? {
            Some(false) => break,
            Some(true) | None => {}
        }
    }
    if let Some(format_defaults) = format_defaults {
        defaults.get_or_insert_default().bun_format_defaults = Some(Box::new(format_defaults));
    }
    Ok(defaults)
}

macro_rules! pretty {
    ($to:expr, $colors:expr, $($arg:tt)*) => {
        #[allow(unused_imports)]
        use std::io::Write as _;
        let _ = bun_core::write_pretty!($to, $colors, $($arg)*);
    };
}

/// `bun lint --help` (`--all`: every flag), as runtime/cli/mod.rs `print_command_help` prints it: through
/// `bun_core::Output` there, into a buffer here. `has_script`: package.json has a "lint" script, which `bun lint` runs.
fn help(all: bool, colors: bool, has_script: bool) -> Vec<u8> {
    let mut out = Vec::new();
    pretty!(
        &mut out,
        colors,
        "<b>Usage<r>: <b><green>bun lint<r> <cyan>[flags]<r> <blue>[...files, directories or patterns]<r>\n  Find and fix problems in JavaScript and TypeScript.\n"
    );
    let help = &bun_lint_driver::cli::HELP;
    if all {
        for group in help.groups {
            pretty!(&mut out, colors, "\n<b>{}:<r>", group.title);
            flags(&mut out, colors, group.params);
            out.push(b'\n');
        }
    } else {
        pretty!(&mut out, colors, "\n<b>Flags:<r>");
        flags(&mut out, colors, &help.common());
        out.push(b'\n');
    }
    pretty!(
        &mut out,
        colors,
        "\n<b>Examples:<r>\n  <b><green>bun lint<r>\n  <b><green>bun lint<r> <cyan>--fix<r> <blue>src<r>\n  <b><green>bun lint<r> <cyan>--rule<r> <blue>'no-console: error'<r>\n\nFull documentation is available at <magenta>https://bun.com/docs/lint<r>\n"
    );
    if !all {
        pretty!(&mut out, colors, "See every flag with <b><green>bun lint<r> <cyan>--help --all<r>\n");
    }
    if has_script {
        pretty!(
            &mut out,
            colors,
            "\n<blue>note<r><d>:<r> package.json has a \"lint\" script, so <b>bun lint<r> runs that script\n  Change the script to <b>\"bun lint\"<r> to use the built-in command, or pass <b>--no-script<r>\n"
        );
    }
    out
}

/// bun_clap's `simple_help`: one line per flag, the descriptions in a column.
fn flags(out: &mut Vec<u8>, colors: bool, params: &[bun_lint_driver::Param]) {
    use bun_clap::Values;
    let shown = |param: &&bun_lint_driver::Param| (param.names.short.is_some() || param.names.long.is_some()) && !param.id.msg.is_empty();
    let width = |param: &bun_lint_driver::Param| {
        param.names.long.map_or(0, <[u8]>::len) + if param.takes_value != Values::None { 6 } else { 0 }
    };
    let column = params.iter().filter(shown).map(width).fold(2, usize::max);
    for param in params.iter().filter(shown) {
        let takes_value = param.takes_value != Values::None;
        out.push(b'\n');
        match param.names.short {
            Some(s) if takes_value && param.names.long.is_none() => {
                pretty!(out, colors, "  <cyan>-{}<r><d><cyan>=\\<val\\><r>", s as char);
            }
            Some(s) => {
                pretty!(out, colors, "  <cyan>-{}<r>", s as char);
            }
            None => out.extend_from_slice(b"    "),
        }
        match param.names.long {
            Some(l) => {
                out.extend_from_slice(if param.names.short.is_some() { b", " } else { b"  " });
                let l = String::from_utf8_lossy(l);
                if takes_value {
                    pretty!(out, colors, "<cyan>--{}<r><d><cyan>=\\<val\\><r>", l);
                } else {
                    pretty!(out, colors, "<cyan>--{}<r>", l);
                }
            }
            None => out.extend_from_slice(b"    "),
        }
        out.extend_from_slice(b"  ");
        out.resize(out.len() + column - width(param), b' ');
        out.extend_from_slice(b"  ");
        out.extend_from_slice(if colors { param.id.msg } else { param.id.msg_plain });
    }
}

/// Whether the nearest package.json from `cwd` has a "lint" script (script_or_command.rs `runs`, `has_script`).
fn has_lint_script(cwd: &[u8]) -> bool {
    use bun_sys::{Fd, File, O};
    for dir in ancestors(cwd) {
        let path = [dir, if dir.ends_with(b"/") { b"" } else { b"/" }, b"package.json"].concat();
        let Ok(text) = File::openat(Fd::cwd(), &path, O::RDONLY, 0).and_then(|file| file.read_to_end()) else {
            continue;
        };
        bun_ast::initialize_store();
        let source = bun_ast::Source::init_path_string(&path, &text);
        let (log, bump) = (bun_ast::Log::init(), bun_alloc::Arena::new());
        return match bun_parsers::json::parse_package_json_utf8(&source, &log, &bump) {
            Ok(json) => (json.as_property(b"scripts"))
                .and_then(|scripts| scripts.expr.as_property(b"lint"))
                .is_some_and(|script| matches!(script.expr.data, bun_ast::ExprData::EString(_))),
            Err(_) => false,
        };
    }
    false
}

/// `path` resolved against `base`, without `.` and `..`.
fn resolve(base: &[u8], path: &[u8]) -> Vec<u8> {
    let mut parts: Vec<&[u8]> = Vec::new();
    let joined = if path.starts_with(b"/") { path.to_vec() } else { [base, b"/", path].concat() };
    for part in joined.split(|&b| b == b'/') {
        match part {
            b"" | b"." => {}
            b".." => {
                parts.pop();
            }
            part => parts.push(part),
        }
    }
    [&b"/"[..], &parts.join(&b'/')].concat()
}

/// Runs `bun lint` with `args` (everything after `lint`) in `cwd`, an absolute path in the VFS. `colors`: ANSI colors
/// in what it prints.
pub fn run(args: &[&[u8]], cwd: &[u8], colors: bool) -> Outcome {
    bun_sema_driver::run_regions_inline_on_this_thread();
    let run_script = |_: &Script| -> Result<Vec<u8>, Vec<u8>> { Err(NO_JAVASCRIPT.to_vec()) };
    let run_git = |_: &git::Command| -> Result<git::Finished, git::NotRun> { Err(git::NotRun::NotFound) };
    let stream = Stream { is_tty: false, colors };
    // The start of a long report; the rest comes back in `Outcome::stdout`.
    let early = std::sync::Mutex::new(Vec::new());
    let print_early = |bytes: &[u8]| early.lock().unwrap().extend_from_slice(bytes);
    let mut command_line: Vec<&[u8]> = vec![b"lint"];
    command_line.extend_from_slice(args);
    let environment = |cwd: Vec<u8>| Environment {
        cwd,
        stdout: stream,
        stderr: stream,
        columns: || 80,
        is_ai_agent: false,
        is_github_action: false,
        libs: bun_sema_driver::Libs::Bundled(libs::BUNDLED),
        print_early: &print_early,
        run_script: &run_script,
        run_git: &run_git,
        command_line: &command_line,
        js_engine: &NoEngine,
        version: bun_core::Global::package_json_version.as_bytes(),
        memory: 0,
    };
    let mut outcome = match Options::parse(args) {
        Err(UsageError(message)) => bun_lint_driver::reject_command_line(&message, &environment(cwd.to_vec())),
        // The rules' documentation is Bun's codegen output (`lint-rule-pages.txt`), which a build without
        // `bun_codegen_embed` reads from the disk it was built on.
        Ok(options) if options.explain.is_some() || (options.rules && options.format.as_deref() == Some(b"json")) => {
            let flag: &[u8] = if options.explain.is_some() { b"--explain" } else { b"--rules -f json" };
            let message = [b"bun lint ", flag, b" isn't available here: the rules' documentation isn't built in. See https://bun.com/docs/lint"].concat();
            bun_lint_driver::reject_command_line(&message, &environment(cwd.to_vec()))
        }
        Ok(options) if options.help => Outcome {
            stdout: help(options.all, colors, has_lint_script(cwd)),
            ..Outcome::default()
        },
        Ok(options) => {
            let cwd = match &options.cwd {
                Some(dir) => resolve(cwd, dir),
                None => cwd.to_vec(),
            };
            let environment = environment(cwd);
            match bunfig_defaults(&environment.cwd, &options, colors) {
                Err(printed) => Outcome {
                    stderr: printed,
                    exit_code: 2,
                    ..Outcome::default()
                },
                Ok(None) => bun_lint_driver::run(&options, &environment),
                Ok(Some(defaults)) => match Options::parse_with_defaults(defaults, args) {
                    Ok(options) => bun_lint_driver::run(&options, &environment),
                    Err(UsageError(message)) => bun_lint_driver::reject_command_line(&message, &environment),
                },
            }
        }
    };
    let mut stdout = early.into_inner().unwrap();
    if !stdout.is_empty() {
        stdout.extend_from_slice(&outcome.stdout);
        outcome.stdout = stdout;
    }
    outcome
}

#[unsafe(no_mangle)]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(len);
    let p = v.as_mut_ptr();
    core::mem::forget(v);
    p
}

/// # Safety
/// `ptr` must come from `alloc(len)`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    drop(unsafe { Vec::from_raw_parts(ptr, 0, len) });
}

#[repr(C)]
pub struct RunOutput {
    pub exit_code: u64,
    pub stdout: *mut u8,
    pub stdout_len: usize,
    pub stderr: *mut u8,
    pub stderr_len: usize,
}

/// `bun lint <args>` in `cwd`: the working directory (an absolute path in the VFS), then the arguments, NUL-separated. The host serves standard input (fd 0) for `--stdin`. `colors`: 1 for ANSI colors in what it prints.
/// Free the result with `run_output_free`.
///
/// # Safety
/// The input range must be readable.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn run_c(input: *const u8, input_len: usize, colors: u32) -> *mut RunOutput {
    let input = unsafe { core::slice::from_raw_parts(input, input_len) };
    let mut parts = input.splitn(2, |&b| b == 0);
    let cwd = parts.next().filter(|it| it.starts_with(b"/")).unwrap_or(b"/");
    let args: Vec<&[u8]> = parts.next().map_or_else(Vec::new, |it| it.split(|&b| b == 0).collect());
    let outcome = run(&args, cwd, colors != 0);
    let leak = |v: Vec<u8>| {
        let b = Box::into_raw(v.into_boxed_slice());
        (b.cast::<u8>(), b.len())
    };
    let (stdout, stdout_len) = leak(outcome.stdout);
    let (stderr, stderr_len) = leak(outcome.stderr);
    Box::into_raw(Box::new(RunOutput { exit_code: u64::from(outcome.exit_code), stdout, stdout_len, stderr, stderr_len }))
}

/// # Safety
/// `out` must come from `run_c`, once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn run_output_free(out: *mut RunOutput) {
    let out = unsafe { Box::from_raw(out) };
    drop(unsafe { Box::from_raw(core::ptr::slice_from_raw_parts_mut(out.stdout, out.stdout_len)) });
    drop(unsafe { Box::from_raw(core::ptr::slice_from_raw_parts_mut(out.stderr, out.stderr_len)) });
}
