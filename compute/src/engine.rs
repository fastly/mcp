//! The server's own QuickJS runtime, and the event loop that serves one request.

use std::cell::RefCell;
use std::io::{Read, Write};
use std::time::Duration;

use rquickjs::module::WriteOptions;
use rquickjs::prelude::Func;
use rquickjs::{
    CatchResultExt, Context, Ctx, Function, Module, Object, Persistent, Runtime, TypedArray, Value,
};

use crate::crypto;
use crate::host::{self, STATE};
use crate::sandbox::Sandbox;

/// Leaves room for about 300 nested calls, after which JavaScript gets a RangeError.
///
/// With a larger value, recursive code can crash the whole instance instead.
const STACK_SIZE: usize = 96 * 1024;

/// `describeSnippetError` in `src/errors.js` uses this name to hide our own code from stack traces.
const BUNDLE_NAME: &str = "sandbox-facade";

struct Engine {
    hooks: Persistent<Object<'static>>,
    context: Context,
}

thread_local! {
    static ENGINE: RefCell<Option<Engine>> = const { RefCell::new(None) };
    static SANDBOX_BUNDLE: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static SPARE_SANDBOX: RefCell<Option<Sandbox>> = const { RefCell::new(None) };
}

pub fn expect<'js, T>(ctx: &Ctx<'js>, what: &str, result: rquickjs::Result<T>) -> T {
    result
        .catch(ctx)
        .unwrap_or_else(|error| panic!("{what} failed: {error}"))
}

fn read_input() -> Vec<u8> {
    let mut input = Vec::new();
    std::io::stdin()
        .read_to_end(&mut input)
        .expect("standard input could not be read");
    input
}

/// The real class of a value, even if someone changed its prototype.
pub fn class_of(value: Value<'_>) -> u32 {
    // SAFETY: `value` is still alive.
    unsafe { rquickjs::qjs::JS_GetClassID(value.as_raw()) }
}

pub fn new_context(runtime: &Runtime) -> Context {
    runtime.set_max_stack_size(STACK_SIZE);
    let context = Context::full(runtime).expect("not enough memory for QuickJS");
    context.with(|ctx| {
        // The original would give every request the same numbers.
        let replaced = ctx
            .globals()
            .get::<_, Object>("Math")
            .and_then(|math| math.set("random", Func::from(crypto::random_float)));
        expect(&ctx, "the setup", replaced);
    });
    context
}

/// Compiles JavaScript from standard input, and writes bytecode to standard output.
///
/// This is a separate step to keep the source code out of the module, which would be much larger.
pub fn compile() {
    let source = read_input();
    let runtime = Runtime::new().expect("not enough memory for QuickJS");
    let bytecode = new_context(&runtime).with(|ctx| {
        let module = expect(
            &ctx,
            "parsing",
            Module::declare(ctx.clone(), BUNDLE_NAME, source),
        );
        let options = WriteOptions {
            strip_source: true,
            ..WriteOptions::default()
        };
        expect(&ctx, "compiling", module.write(options))
    });
    let mut stdout = std::io::stdout();
    stdout
        .write_all(&bytecode)
        .and_then(|()| stdout.flush())
        .expect("the bytecode could not be written");
}

pub fn evaluate(ctx: &Ctx<'_>, bytecode: &[u8]) -> rquickjs::Result<()> {
    // SAFETY: the bytecode was made by `compile`, with the same version of QuickJS.
    let module = unsafe { Module::load(ctx.clone(), bytecode) }?;
    let (_, done) = module.eval()?;
    done.finish()
}

/// Starts the server and a sandbox at build time.
/// Standard input has the size of the sandbox's bytecode on four bytes, that bytecode, then the server's.
pub fn load() {
    let mut input = read_input();
    let (length, bundles) = input.split_first_chunk().expect("no bundle was given");
    let (sandbox, server) = bundles.split_at(u32::from_le_bytes(*length) as usize);

    let runtime = Runtime::new().expect("not enough memory for QuickJS");
    let context = new_context(&runtime);
    let hooks = context.with(|ctx| {
        let hooks = host::install(&ctx)
            .and_then(|()| evaluate(&ctx, server))
            .and_then(|()| ctx.globals().get::<_, Object>("hooks"));
        Persistent::save(&ctx, expect(&ctx, "the server bundle", hooks))
    });
    runtime.run_gc();

    SPARE_SANDBOX.set(Some(Sandbox::new(sandbox)));
    SANDBOX_BUNDLE.set(sandbox.to_vec());
    ENGINE.set(Some(Engine { hooks, context }));
    // The memory gets saved even after it is freed, but zeros take no space in the module.
    input.fill(0);
}

/// Returns the sandbox made at build time, or a new one if it was already used.
pub fn take_sandbox() -> Sandbox {
    SPARE_SANDBOX
        .take()
        .unwrap_or_else(|| SANDBOX_BUNDLE.with_borrow(|bundle| Sandbox::new(bundle)))
}

pub fn serve() {
    ENGINE.with_borrow(|engine| {
        let engine = engine.as_ref().expect("this module was not initialized");
        engine.context.with(|ctx| {
            if let Err(error) = run(&ctx, &engine.hooks).catch(&ctx) {
                eprintln!("[fastly-mcp] {error}");
            }
        });
    });
    let responded = STATE.with_borrow(|state| state.responded);
    if !responded {
        fastly::Response::from_status(500)
            .with_body_text_plain("Internal error\n")
            .send_to_client();
    }
}

fn run<'js>(ctx: &Ctx<'js>, hooks: &Persistent<Object<'static>>) -> rquickjs::Result<()> {
    let hooks = hooks.clone().restore(ctx)?;
    let run_timers: Function = hooks.get("runTimers")?;
    let on_answer: Function = hooks.get("onAnswer")?;
    let on_failure: Function = hooks.get("onFailure")?;

    hooks
        .get::<_, Function>("serve")?
        .call::<_, ()>((host::receive(ctx)?,))?;
    loop {
        settle(ctx, &hooks)?;
        let next_timer: Option<f64> = run_timers.call(())?;
        settle(ctx, &hooks)?;
        if STATE.with_borrow(|state| state.finished) {
            return Ok(());
        }
        let timeout = STATE.with_borrow(|state| {
            let next_timer = next_timer.map(|ms| Duration::from_secs_f64(ms / 1000.0));
            let time_left = state.sandbox.as_ref().and_then(Sandbox::time_left);
            next_timer.into_iter().chain(time_left).min()
        });
        if timeout.is_none() && STATE.with_borrow(|state| state.network.is_idle()) {
            eprintln!("[fastly-mcp] The server is waiting for something that cannot happen");
            return Ok(());
        }
        match STATE.with_borrow_mut(|state| state.network.wait(timeout)) {
            Some((id, Ok(answer))) => {
                let body = answer
                    .body
                    .map(|bytes| TypedArray::<u8>::new(ctx.clone(), bytes))
                    .transpose()?;
                on_answer.call::<_, ()>((
                    id,
                    answer.status,
                    answer.reason,
                    answer.headers,
                    body,
                ))?;
            }
            Some((id, Err(message))) => on_failure.call::<_, ()>((id, message))?,
            None => {}
        }
    }
}

/// Runs the server and the snippet until both have to wait.
fn settle<'js>(ctx: &Ctx<'js>, hooks: &Object<'js>) -> rquickjs::Result<()> {
    let on_message: Function = hooks.get("onSandboxMessage")?;
    loop {
        while let Err(error) = ctx.drain_jobs() {
            eprintln!("[fastly-mcp] {:?}", error.into_value(ctx));
        }
        let messages = STATE.with_borrow(|state| {
            state
                .sandbox
                .as_ref()
                .map(Sandbox::pump)
                .unwrap_or_default()
        });
        if messages.is_empty() {
            return Ok(());
        }
        for message in messages {
            on_message.call::<_, ()>((message.kind, message.id, message.payload))?;
        }
    }
}
