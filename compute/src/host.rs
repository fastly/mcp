//! What the server can do with Fastly Compute, as the `host` object in JavaScript.

use std::cell::RefCell;
use std::io::{Read, Write};
use std::time::{Duration, Instant};

use fastly::cache::core::{self as cache, CacheKey};
use fastly::erl::{CounterDuration, RateCounter};
use fastly::handle::{BodyHandle, RequestHandle, ResponseHandle, StreamingBodyHandle};
use fastly::http::purge::purge_surrogate_key;
use fastly::http::{HeaderName, HeaderValue, StatusCode};
use fastly::log::Endpoint;
use fastly::{ConfigStore, SecretStore, config_store, secret_store};
use rquickjs::convert::List;
use rquickjs::prelude::{Func, Opt};
use rquickjs::{Ctx, Exception, Object, Result, TypedArray};

use crate::net::{HEADER_BYTES, Network, Outgoing};
use crate::sandbox::Sandbox;
use crate::text::{Bytes, Text, view};
use crate::{crypto, engine, fast, text};

const URL_BYTES: usize = 8 * 1024;

#[derive(Default)]
pub struct State {
    started: Option<Instant>,
    body: Option<BodyHandle>,
    stream: Option<StreamingBodyHandle>,
    pub responded: bool,
    pub finished: bool,
    pub network: Network,
    pub sandbox: Option<Sandbox>,
}

thread_local! {
    pub static STATE: RefCell<State> = RefCell::default();
}

fn with_state<T>(f: impl FnOnce(&mut State) -> T) -> T {
    STATE.with_borrow_mut(f)
}

fn fail(ctx: &Ctx<'_>, what: &str, error: impl std::fmt::Display) -> rquickjs::Error {
    Exception::throw_message(ctx, &format!("{what}: {error}"))
}

/// Returns the client's request, but not its body, since we don't know yet if the client is allowed to send one.
pub fn receive<'js>(ctx: &Ctx<'js>) -> Result<Object<'js>> {
    with_state(|state| state.started = Some(Instant::now()));
    let (request, body) = fastly::handle::client_request_and_body();
    let method = request
        .get_method(URL_BYTES)
        .expect("the client sent an oversized method");
    let url = request
        .get_url(URL_BYTES)
        .expect("the client sent an oversized URL");
    let incoming = Object::new(ctx.clone())?;
    incoming.set("method", method.as_str())?;
    incoming.set("url", url.as_str())?;
    incoming.set("headers", client_headers(&request))?;
    let address = request
        .client_ip_addr()
        .map(|address| address.to_canonical());
    incoming.set("address", address.map(|address| address.to_string()))?;
    with_state(|state| state.body = Some(body));
    Ok(incoming)
}

fn client_headers(request: &RequestHandle) -> Vec<String> {
    let mut headers = Vec::new();
    for name in request.get_header_names(HEADER_BYTES).flatten() {
        for value in request.get_header_values(&name, HEADER_BYTES).flatten() {
            headers.push(name.as_str().to_owned());
            headers.push(String::from_utf8_lossy(value.as_bytes()).into_owned());
        }
    }
    headers
}

/// Returns `null` when the body is over `limit` bytes.
fn read_body<'js>(ctx: Ctx<'js>, limit: usize) -> Result<Option<Bytes<'js>>> {
    let body = with_state(|state| state.body.take());
    let mut bytes = Vec::new();
    if let Some(body) = body {
        body.take(limit as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| fail(&ctx, "The request body could not be read", e))?;
    }
    if bytes.len() > limit {
        return Ok(None);
    }
    TypedArray::new(ctx, bytes).map(Some)
}

/// Without a body, `write` has to be called to send one.
fn respond<'js>(
    ctx: Ctx<'js>,
    status: u16,
    headers: Vec<String>,
    body: Opt<Bytes<'js>>,
) -> Result<()> {
    let status = StatusCode::from_u16(status).map_err(|e| fail(&ctx, "Bad status", e))?;
    let mut response = ResponseHandle::new();
    response.set_status(status);
    for pair in headers.as_chunks::<2>().0 {
        let name = HeaderName::from_bytes(pair[0].as_bytes())
            .map_err(|e| fail(&ctx, "Bad header name", e))?;
        let value =
            HeaderValue::from_str(&pair[1]).map_err(|e| fail(&ctx, "Bad header value", e))?;
        response.append_header(&name, &value);
    }
    with_state(|state| {
        state.responded = true;
        match body.0 {
            Some(body) => response.send_to_client(BodyHandle::from(view(&body))),
            None => state.stream = Some(response.stream_to_client(BodyHandle::new())),
        }
    });
    Ok(())
}

fn write<'js>(ctx: Ctx<'js>, chunk: Bytes<'js>) -> Result<()> {
    with_state(|state| match &mut state.stream {
        Some(stream) => stream
            .write_all(view(&chunk))
            .and_then(|()| stream.flush())
            .map_err(|e| fail(&ctx, "The client stopped listening", e)),
        None => Ok(()),
    })
}

fn end() {
    with_state(|state| {
        if let Some(stream) = state.stream.take() {
            // This fails when the client is already gone.
            let _ = stream.finish();
        }
        state.finished = true;
    });
}

fn send<'js>(
    ctx: Ctx<'js>,
    id: u32,
    backend: String,
    List((method, url)): List<(String, String)>,
    headers: Vec<String>,
    body: Option<Bytes<'js>>,
    max_bytes: usize,
) -> Result<()> {
    let outgoing = Outgoing {
        id,
        backend,
        method,
        url,
        headers,
        body: body.map(|body| view(&body).to_vec()),
        max_bytes,
    };
    with_state(|state| state.network.send(outgoing)).map_err(|e| Exception::throw_message(&ctx, &e))
}

fn config(ctx: Ctx<'_>, store: String, key: String) -> Result<Option<String>> {
    match ConfigStore::try_open(&store) {
        Ok(store) => store
            .try_get(&key)
            .map_err(|e| fail(&ctx, "The config store could not be read", e)),
        Err(config_store::OpenError::ConfigStoreDoesNotExist) => Ok(None),
        Err(e) => Err(fail(&ctx, "The config store could not be opened", e)),
    }
}

/// Returns nothing if there is no such store or secret.
/// Anything else that goes wrong has to throw, or the server would think that it has no password.
fn secret(ctx: Ctx<'_>, store: String, key: String) -> Result<Option<String>> {
    let store = match SecretStore::open(&store) {
        Ok(store) => store,
        Err(secret_store::OpenError::SecretStoreDoesNotExist(_)) => return Ok(None),
        Err(e) => return Err(fail(&ctx, "The secret store could not be opened", e)),
    };
    let secret = store
        .try_get(&key)
        .map_err(|e| fail(&ctx, "The secret store could not be read", e))?;
    let Some(secret) = secret else {
        return Ok(None);
    };
    let bytes = secret
        .try_plaintext()
        .map_err(|e| fail(&ctx, "The secret could not be read", e))?;
    String::from_utf8(bytes.to_vec())
        .map(Some)
        .map_err(|_| Exception::throw_message(&ctx, "The secret is not valid UTF-8"))
}

/// Returns how many events `entry` had in the last `seconds`, and counts a new one first if `add` is set.
/// Returns nothing if the account doesn't have rate limiting.
fn count(counter: String, entry: String, seconds: u32, add: bool) -> Option<u32> {
    let duration = match seconds {
        10 => CounterDuration::TenSec,
        _ => CounterDuration::SixtySecs,
    };
    let counter = RateCounter::open(&counter);
    if add {
        counter.increment(&entry, 1).ok()?;
    }
    counter.lookup_count(&entry, duration).ok()
}

fn cache_get(key: String) -> Option<String> {
    let found = cache::lookup(CacheKey::from(key)).execute().ok()??;
    if !found.is_usable() {
        return None;
    }
    let mut text = String::new();
    found.to_stream().ok()?.read_to_string(&mut text).ok()?;
    Some(text)
}

// It doesn't matter if this fails, since the cache only saves some time.
fn cache_put(key: String, value: String, seconds: f64) {
    let entry = cache::insert(
        CacheKey::from(key.clone()),
        Duration::from_secs_f64(seconds),
    )
    // `cache_delete` needs this.
    .surrogate_keys([key.as_str()])
    .execute();
    if let Ok(mut body) = entry
        && body.write_all(value.as_bytes()).is_ok()
    {
        let _ = body.finish();
    }
}

/// Deletes an entry from every location, and not only from this one.
fn cache_delete(key: String) {
    let _ = purge_surrogate_key(&key);
}

fn log(endpoint: Option<String>, Text(line): Text) {
    match endpoint.and_then(|name| Endpoint::try_from_name(&name).ok()) {
        Some(mut endpoint) => {
            let _ = writeln!(endpoint, "{line}");
        }
        None => println!("{line}"),
    }
}

fn start_sandbox(Text(code): Text, milliseconds: u64, max_bytes: usize) {
    let sandbox = engine::take_sandbox();
    sandbox.start(&code, Duration::from_millis(milliseconds), max_bytes);
    with_state(|state| state.sandbox = Some(sandbox));
}

fn answer_sandbox(id: u32, reply: String) {
    with_state(|state| {
        if let Some(sandbox) = &state.sandbox {
            sandbox.answer(id, &reply);
        }
    });
}

/// Milliseconds since the request arrived, or zero at build time.
fn now() -> f64 {
    with_state(|state| state.started)
        .map_or(0.0, |started| started.elapsed().as_secs_f64() * 1000.0)
}

pub fn install(ctx: &Ctx<'_>) -> Result<()> {
    let host = Object::new(ctx.clone())?;
    host.set("now", Func::from(now))?;
    host.set("classOf", Func::from(engine::class_of))?;
    host.set("random", Func::from(crypto::random))?;
    host.set("hmacSha256", Func::from(crypto::hmac_sha256))?;
    host.set("hkdfSha256", Func::from(crypto::hkdf_sha256))?;
    host.set("fastDeriveKey", Func::from(fast::derive_key))?;
    host.set("fastSboxes", Func::from(fast::sboxes))?;
    host.set("fastSequence", Func::from(fast::sequence))?;
    host.set("fastEncrypt", Func::from(fast::encrypt))?;
    host.set("fastDecrypt", Func::from(fast::decrypt))?;
    host.set("equal", Func::from(crypto::equal))?;
    host.set("encode", Func::from(text::encode))?;
    host.set("decode", Func::from(text::decode))?;
    host.set("tokenFinder", Func::from(text::token_finder))?;
    host.set("parseUrl", Func::from(text::parse_url))?;
    host.set("readBody", Func::from(read_body))?;
    host.set("respond", Func::from(respond))?;
    host.set("write", Func::from(write))?;
    host.set("end", Func::from(end))?;
    host.set("send", Func::from(send))?;
    host.set(
        "cancel",
        Func::from(|id: u32| with_state(|state| state.network.cancel(id))),
    )?;
    host.set("config", Func::from(config))?;
    host.set("secret", Func::from(secret))?;
    host.set("count", Func::from(count))?;
    host.set("cacheGet", Func::from(cache_get))?;
    host.set("cachePut", Func::from(cache_put))?;
    host.set("cacheDelete", Func::from(cache_delete))?;
    host.set("log", Func::from(log))?;
    host.set("startSandbox", Func::from(start_sandbox))?;
    host.set("answerSandbox", Func::from(answer_sandbox))?;
    host.set(
        "stopSandbox",
        Func::from(|| drop(with_state(|state| state.sandbox.take()))),
    )?;
    ctx.globals().set("host", host)
}
