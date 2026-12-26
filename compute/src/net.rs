//! Sends requests to the Fastly API, several at a time.

use std::io::Read;
use std::time::Duration;

use fastly::handle::{
    BodyHandle, CacheOverride, PendingRequestHandle, PollHandleResult, RequestHandle,
};
use fastly::http::{HeaderName, HeaderValue, Method, Url};

pub const HEADER_BYTES: usize = 128 * 1024;
const CHUNK_BYTES: usize = 64 * 1024;

pub struct Outgoing {
    pub id: u32,
    pub backend: String,
    pub method: String,
    pub url: String,
    /// Each name comes before its value.
    pub headers: Vec<String>,
    pub body: Option<Vec<u8>>,
    /// The limit for the response body.
    pub max_bytes: usize,
}

pub struct Answer {
    pub status: u16,
    pub reason: String,
    /// Each name comes before its value.
    pub headers: Vec<String>,
    /// `None` if it was over the limit.
    pub body: Option<Vec<u8>>,
}

struct Pending {
    id: u32,
    max_bytes: usize,
    stage: Stage,
}

/// What a request is waiting for.
/// Reading too early would block everything else.
enum Stage {
    Headers(PendingRequestHandle),
    Body(Answer, BodyHandle),
}

impl Stage {
    fn as_u32(&self) -> u32 {
        match self {
            Self::Headers(handle) => handle.as_u32(),
            // SAFETY: the handle stays open while this number is in use.
            Self::Body(_, handle) => unsafe { handle.as_u32() },
        }
    }
}

#[derive(Default)]
pub struct Network {
    pending: Vec<Pending>,
}

impl Network {
    pub fn is_idle(&self) -> bool {
        self.pending.is_empty()
    }

    pub fn send(&mut self, outgoing: Outgoing) -> Result<(), String> {
        let method = Method::from_bytes(outgoing.method.as_bytes()).map_err(|e| e.to_string())?;
        let url = Url::parse(&outgoing.url).map_err(|e| e.to_string())?;
        let mut request = RequestHandle::new();
        request.set_method(&method);
        request.set_url(&url);
        for pair in outgoing.headers.as_chunks::<2>().0 {
            let name = HeaderName::from_bytes(pair[0].as_bytes()).map_err(|e| e.to_string())?;
            let value = HeaderValue::from_str(&pair[1]).map_err(|e| e.to_string())?;
            request.append_header(&name, &value);
        }
        // Responses are private, so they must not be cached.
        request.set_cache_override(&CacheOverride::pass());
        let body = outgoing.body.map_or_else(BodyHandle::new, BodyHandle::from);
        let handle = request
            .send_async(body, &outgoing.backend)
            .map_err(|e| e.to_string())?;
        self.pending.push(Pending {
            id: outgoing.id,
            max_bytes: outgoing.max_bytes,
            stage: Stage::Headers(handle),
        });
        Ok(())
    }

    pub fn cancel(&mut self, id: u32) {
        self.pending.retain(|pending| pending.id != id);
    }

    /// Waits for some progress or for the timeout, and returns a request once it is over.
    pub fn wait(&mut self, timeout: Option<Duration>) -> Option<(u32, Result<Answer, String>)> {
        if self.pending.is_empty() {
            if let Some(timeout) = timeout {
                std::thread::sleep(timeout);
            }
            return None;
        }
        let ready = self.select(timeout)?;
        let pending = self.pending.remove(ready);
        let progress = match pending.stage {
            Stage::Headers(handle) => read_headers(handle),
            Stage::Body(answer, body) => read_some(answer, body, pending.max_bytes),
        };
        match progress {
            Ok(Progress::Waiting(stage)) => {
                // Goes last, so that it doesn't keep the others waiting.
                self.pending.push(Pending { stage, ..pending });
                None
            }
            Ok(Progress::Done(answer)) => Some((pending.id, Ok(answer))),
            Err(message) => Some((pending.id, Err(message))),
        }
    }

    // The SDK can't wait with a timeout.
    fn select(&self, timeout: Option<Duration>) -> Option<usize> {
        let handles: Vec<u32> = self.pending.iter().map(|p| p.stage.as_u32()).collect();
        // Zero would mean "no timeout".
        let timeout_ms = timeout.map_or(0, |t| (t.as_millis() as u32).max(1));
        let mut ready = 0;
        let status = unsafe {
            fastly_sys::fastly_async_io::select(
                handles.as_ptr(),
                handles.len(),
                timeout_ms,
                &mut ready,
            )
        };
        assert!(
            status.is_ok(),
            "waiting for backend requests failed: {status:?}"
        );
        (ready != u32::MAX).then_some(ready as usize)
    }
}

enum Progress {
    Waiting(Stage),
    Done(Answer),
}

fn read_headers(handle: PendingRequestHandle) -> Result<Progress, String> {
    let (response, body) = match handle.poll() {
        PollHandleResult::Pending(handle) => return Ok(Progress::Waiting(Stage::Headers(handle))),
        PollHandleResult::Done(result) => result.map_err(|e| e.to_string())?,
    };
    let mut headers = Vec::new();
    for name in response.get_header_names(HEADER_BYTES) {
        let name = name.map_err(|e| format!("{e:?}"))?;
        for value in response.get_header_values(&name, HEADER_BYTES) {
            let value = value.map_err(|e| format!("{e:?}"))?;
            headers.push(name.as_str().to_owned());
            headers.push(String::from_utf8_lossy(value.as_bytes()).into_owned());
        }
    }
    let status = response.get_status();
    let answer = Answer {
        status: status.as_u16(),
        reason: status.canonical_reason().unwrap_or_default().to_owned(),
        headers,
        body: Some(Vec::new()),
    };
    Ok(Progress::Waiting(Stage::Body(answer, body)))
}

fn read_some(
    mut answer: Answer,
    mut body: BodyHandle,
    max_bytes: usize,
) -> Result<Progress, String> {
    let bytes = answer.body.get_or_insert_default();
    let known = bytes.len();
    bytes.resize(known + CHUNK_BYTES, 0);
    let read = body.read(&mut bytes[known..]).map_err(|e| e.to_string())?;
    bytes.truncate(known + read);
    if bytes.len() > max_bytes {
        answer.body = None;
    } else if read > 0 {
        return Ok(Progress::Waiting(Stage::Body(answer, body)));
    }
    Ok(Progress::Done(answer))
}
