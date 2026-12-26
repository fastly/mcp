//! What the server gets from `node:crypto` on other platforms.

use hmac_sha256::{HKDF, HMAC, Hash};
use rquickjs::{Ctx, Exception, Result, TypedArray};

use crate::text::{Bytes, view};

pub fn random<'js>(ctx: Ctx<'js>, len: usize) -> Result<Bytes<'js>> {
    let mut bytes = vec![0; len];
    getrandom::fill(&mut bytes)
        .map_err(|_| Exception::throw_message(&ctx, "No random bytes are available"))?;
    TypedArray::new(ctx, bytes)
}

pub fn random_float(ctx: Ctx<'_>) -> Result<f64> {
    let bits = getrandom::u64()
        .map_err(|_| Exception::throw_message(&ctx, "No random bytes are available"))?;
    Ok((bits >> 11) as f64 / (1u64 << 53) as f64)
}

pub fn digest<'js>(ctx: Ctx<'js>, algorithm: String, data: Bytes<'js>) -> Result<Bytes<'js>> {
    let data = view(&data);
    let hash = match algorithm.to_ascii_uppercase().as_str() {
        "SHA-1" => hmac_sha1_compact::Hash::hash(data).to_vec(),
        "SHA-256" => Hash::hash(data).to_vec(),
        "SHA-384" => hmac_sha512::sha384::Hash::hash(data).to_vec(),
        "SHA-512" => hmac_sha512::Hash::hash(data).to_vec(),
        _ => {
            let message = format!("Unsupported digest algorithm: {algorithm}");
            return Err(Exception::throw_message(&ctx, &message));
        }
    };
    TypedArray::new(ctx, hash)
}

pub fn hmac_sha256(ctx: Ctx<'_>, key: String, data: String) -> Result<Bytes<'_>> {
    TypedArray::new(ctx, HMAC::mac(data, key).to_vec())
}

pub fn hkdf_sha256(
    ctx: Ctx<'_>,
    key: String,
    salt: String,
    info: String,
    len: usize,
) -> Result<Bytes<'_>> {
    let mut out = vec![0; len];
    HKDF::expand(&mut out, HKDF::extract(salt, key), info);
    TypedArray::new(ctx, out)
}

/// Takes the same time wherever the strings differ.
pub fn equal(a: String, b: String) -> bool {
    Hash::verify(a, &Hash::hash(b.as_bytes()))
}
