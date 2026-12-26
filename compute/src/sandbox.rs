//! Runs a snippet in its own QuickJS runtime, so that it can't get to the token.
//! It only exchanges strings with the server.

use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::time::{Duration, Instant};

use rquickjs::context::EvalOptions;
use rquickjs::prelude::Func;
use rquickjs::{Context, Ctx, Exception, Function, Object, Persistent, Runtime, Value};

use crate::memory::LimitedAllocator;
use crate::{crypto, engine, text};

const MEMORY_LIMIT: usize = 40 * 1024 * 1024;

pub struct Message {
    pub kind: String,
    pub id: u32,
    pub payload: String,
}

#[derive(Default)]
struct Mailbox {
    messages: RefCell<Vec<Message>>,
    queued_bytes: Cell<usize>,
    max_bytes: Cell<usize>,
    unanswered: Cell<usize>,
    finished: Cell<bool>,
}

impl Mailbox {
    /// Asks the server for an API call.
    fn call_api(&self, id: u32, payload: String) -> Result<(), String> {
        let queued = self.queued_bytes.get() + payload.len();
        let max_bytes = self.max_bytes.get();
        if queued > max_bytes {
            return Err(format!(
                "The snippet sent more than {max_bytes} bytes at once. Send less data per call."
            ));
        }
        self.queued_bytes.set(queued);
        self.unanswered.set(self.unanswered.get() + 1);
        self.push("api", id, payload);
        Ok(())
    }

    /// Tells the server how the snippet ended.
    fn finish(&self, outcome: &str, payload: String) {
        self.finished.set(true);
        let queued = self.queued_bytes.get() + payload.len();
        if queued > self.max_bytes.get() {
            self.push("tooLarge", 0, queued.to_string());
        } else {
            self.push(outcome, 0, payload);
        }
    }

    fn push(&self, kind: &str, id: u32, payload: String) {
        let kind = kind.to_owned();
        self.messages
            .borrow_mut()
            .push(Message { kind, id, payload });
    }
}

pub struct Sandbox {
    // These two have to be dropped before the context, so they come first.
    run: Persistent<Function<'static>>,
    settle: Persistent<Function<'static>>,
    context: Context,
    mailbox: Rc<Mailbox>,
    deadline: Rc<Cell<Option<Instant>>>,
    out_of_memory: Rc<Cell<bool>>,
}

impl Sandbox {
    /// `bundle` is the bytecode of `js/sandbox.js`.
    pub fn new(bundle: &[u8]) -> Self {
        let out_of_memory: Rc<Cell<bool>> = Rc::default();
        let allocator = LimitedAllocator::new(MEMORY_LIMIT, Rc::clone(&out_of_memory));
        let runtime = Runtime::new_with_alloc(allocator).expect("not enough memory for a sandbox");
        let context = engine::new_context(&runtime);
        let mailbox = Rc::new(Mailbox::default());
        let (run, settle) = context.with(|ctx| {
            engine::expect(&ctx, "the sandbox bundle", install(&ctx, bundle, &mailbox))
        });

        let deadline: Rc<Cell<Option<Instant>>> = Rc::default();
        let limit = Rc::clone(&deadline);
        runtime.set_interrupt_handler(Some(Box::new(move || {
            limit.get().is_some_and(|limit| Instant::now() >= limit)
        })));
        Self {
            run,
            settle,
            context,
            mailbox,
            deadline,
            out_of_memory,
        }
    }

    /// `max_bytes` is how much the snippet can send to the server at once.
    pub fn start(&self, code: &str, time_limit: Duration, max_bytes: usize) {
        self.deadline.set(Some(Instant::now() + time_limit));
        self.mailbox.max_bytes.set(max_bytes);
        self.call(&self.run, (code,));
    }

    pub fn time_left(&self) -> Option<Duration> {
        let deadline = self.deadline.get()?;
        Some(deadline.saturating_duration_since(Instant::now()))
    }

    pub fn answer(&self, id: u32, reply: &str) {
        let unanswered = &self.mailbox.unanswered;
        unanswered.set(unanswered.get().saturating_sub(1));
        self.call(&self.settle, (id, reply));
    }

    // This can only fail when the time or the memory runs out, and `pump` reports both.
    fn call<A>(&self, function: &Persistent<Function<'static>>, args: A)
    where
        A: for<'js> rquickjs::function::IntoArgs<'js>,
    {
        self.context.with(|ctx| {
            if let Ok(function) = function.clone().restore(&ctx)
                && function.call::<_, Value>(args).is_err()
            {
                ctx.catch();
            }
        });
    }

    /// Runs the snippet until it has to wait, then returns what it sent.
    pub fn pump(&self) -> Vec<Message> {
        self.context.with(|ctx| {
            while let Err(error) = ctx.drain_jobs() {
                drop(error.into_value(&ctx));
            }
        });
        if !self.mailbox.finished.get()
            && let Some(outcome) = self.interrupted()
        {
            self.mailbox.finish(outcome, String::new());
        }
        self.mailbox.queued_bytes.set(0);
        self.mailbox.messages.take()
    }

    /// Why the snippet can't go on, if that's the case.
    fn interrupted(&self) -> Option<&'static str> {
        if self.time_left().is_some_and(|left| left.is_zero()) {
            Some("timeout")
        } else if self.mailbox.unanswered.get() > 0 {
            None
        } else if self.out_of_memory.get() {
            Some("oom")
        } else {
            Some("stalled")
        }
    }
}

type Entries = (Persistent<Function<'static>>, Persistent<Function<'static>>);

fn install(ctx: &Ctx<'_>, bundle: &[u8], mailbox: &Rc<Mailbox>) -> rquickjs::Result<Entries> {
    let host = Object::new(ctx.clone())?;
    let sender = Rc::clone(mailbox);
    host.set(
        "callApi",
        Func::from(move |ctx: Ctx<'_>, id: u32, payload: String| {
            sender
                .call_api(id, payload)
                .map_err(|message| Exception::throw_message(&ctx, &message))
        }),
    )?;
    let sender = Rc::clone(mailbox);
    host.set(
        "finish",
        Func::from(move |outcome: String, payload: String| sender.finish(&outcome, payload)),
    )?;
    host.set("digest", Func::from(crypto::digest))?;
    host.set("classOf", Func::from(engine::class_of))?;
    host.set("evaluate", Func::from(evaluate))?;
    host.set("encode", Func::from(text::encode))?;
    host.set("tokenFinder", Func::from(text::token_finder))?;
    ctx.globals().set("host", host.clone())?;

    engine::evaluate(ctx, bundle)?;
    Ok((
        Persistent::save(ctx, host.get::<_, Function>("run")?),
        Persistent::save(ctx, host.get::<_, Function>("settle")?),
    ))
}

/// `name` is the file name in stack traces.
fn evaluate<'js>(ctx: Ctx<'js>, code: String, name: String) -> rquickjs::Result<Value<'js>> {
    let mut options = EvalOptions::default();
    options.strict = false;
    options.filename = Some(name);
    ctx.eval_with_options(code, options)
}
