//! What QuickJS doesn't have for text, bytes and URLs.

use rquickjs::convert::List;
use rquickjs::{Ctx, Exception, FromJs, Function, Result, TypedArray, Value};
use url::{Url, quirks};

pub type Bytes<'js> = TypedArray<'js, u8>;

/// The content of a typed array.
/// It must not be used any more after going back to JavaScript, which could change or free it.
pub fn view<'a>(bytes: &'a Bytes<'_>) -> &'a [u8] {
    // SAFETY: the callers are done with the slice before they return to JavaScript.
    unsafe { bytes.as_bytes() }.unwrap_or_default()
}

/// Text that can come from anyone.
/// JavaScript allows half of a surrogate pair, but Rust doesn't, so it becomes a replacement character.
pub struct Text(pub String);

impl<'js> FromJs<'js> for Text {
    fn from_js(ctx: &Ctx<'js>, value: Value<'js>) -> Result<Self> {
        let text = rquickjs::String::from_js(ctx, value)?.to_cstring()?;
        let mut bytes = text.as_bytes().to_vec();
        if std::str::from_utf8(&bytes).is_err() {
            for i in 0..bytes.len() - 2 {
                if bytes[i] == 0xed && bytes[i + 1] >= 0xa0 {
                    bytes[i..i + 3].copy_from_slice("\u{fffd}".as_bytes());
                }
            }
        }
        Ok(Self(String::from_utf8(bytes)?))
    }
}

struct CharSet([bool; 128]);

impl CharSet {
    fn new(chars: &str) -> Self {
        Self(std::array::from_fn(|i| chars.contains(i as u8 as char)))
    }

    fn contains(&self, c: char) -> bool {
        self.0.get(c as usize).is_some_and(|&found| found)
    }
}

pub fn encode(ctx: Ctx<'_>, Text(text): Text) -> Result<Bytes<'_>> {
    TypedArray::new(ctx, text.into_bytes())
}

pub fn decode<'js>(ctx: Ctx<'js>, bytes: Bytes<'js>, fatal: bool) -> Result<String> {
    let bytes = view(&bytes);
    if !fatal {
        return Ok(String::from_utf8_lossy(bytes).into_owned());
    }
    match std::str::from_utf8(bytes) {
        Ok(text) => Ok(text.to_owned()),
        Err(_) => Err(Exception::throw_type(
            &ctx,
            "The encoded data was not valid UTF-8",
        )),
    }
}

/// The parts of a URL, in the order that `web.js` expects.
pub fn parse_url(Text(text): Text, base: Option<Text>) -> Option<Vec<String>> {
    let url = match base {
        Some(Text(base)) => Url::parse(&base).ok()?.join(&text),
        None => Url::parse(&text),
    }
    .ok()?;
    Some(vec![
        quirks::href(&url).to_owned(),
        quirks::origin(&url),
        quirks::protocol(&url).to_owned(),
        quirks::hostname(&url).to_owned(),
        quirks::pathname(&url).to_owned(),
        quirks::hash(&url).to_owned(),
    ])
}

/// Returns a function that finds the words of a text that could be a secret.
///
/// Such a word has a known prefix and is long enough, or looks as random and as long as a token.
/// The function returns where each word starts and ends.
pub fn token_finder<'js>(
    ctx: Ctx<'js>,
    word_chars: String,
    prefixes: Vec<List<(String, usize)>>,
    runs: Vec<List<(String, usize, usize)>>,
) -> Result<Function<'js>> {
    let word_chars = CharSet::new(&word_chars);
    let runs: Vec<_> = runs
        .into_iter()
        .map(|List((alphabet, min, max))| (CharSet::new(&alphabet), min..=max))
        .collect();
    let could_be_secret = move |word: &str| {
        let has_prefix = prefixes.iter().any(|List((prefix, min))| {
            word.len() >= *min && word.find(prefix).is_some_and(|at| word.len() - at >= *min)
        });
        has_prefix
            || runs.iter().any(|(alphabet, lengths)| {
                word.len() >= *lengths.start()
                    && word
                        .split(|c| !alphabet.contains(c))
                        .any(|run| lengths.contains(&run.len()))
            })
    };
    Function::new(ctx, move |Text(text): Text| {
        let is_separator = |c: char| !word_chars.contains(c);
        let mut found = Vec::new();
        let mut offset = 0;
        for piece in text.split_inclusive(is_separator) {
            let word = piece.trim_end_matches(is_separator);
            if could_be_secret(word) {
                found.extend([offset, offset + word.len() as u32]);
            }
            offset += piece.encode_utf16().count() as u32;
        }
        found
    })
}
