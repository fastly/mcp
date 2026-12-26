//! The slow parts of fast-cipher, which `js/shims/fast-cipher-core.js` puts back in the JavaScript.

use aes_wasm::{aes128ctr, cmac_aes128};
use rquickjs::{Ctx, Exception, Result, TypedArray};

use crate::text::{Bytes, view};

fn block<'js>(ctx: &Ctx<'js>, bytes: &[u8]) -> Result<[u8; 16]> {
    bytes
        .try_into()
        .map_err(|_| Exception::throw_range(ctx, "The key material has the wrong size"))
}

pub fn derive_key<'js>(
    ctx: Ctx<'js>,
    key: Bytes<'js>,
    input: Bytes<'js>,
    len: usize,
) -> Result<Bytes<'js>> {
    let key = block(&ctx, view(&key))?;
    let mut output = Vec::with_capacity(len + 16);
    for counter in 0u32.. {
        if output.len() >= len {
            break;
        }
        let message = [&counter.to_be_bytes(), view(&input)].concat();
        output.extend_from_slice(&cmac_aes128::mac(message, &key));
    }
    output.truncate(len);
    TypedArray::new(ctx, output)
}

const KEYSTREAM_BLOCKS: usize = 256;

struct Prng {
    key: [u8; 16],
    counter: u128,
    keystream: Vec<u8>,
    used: usize,
}

impl Prng {
    fn new(key: [u8; 16], nonce: u128) -> Self {
        Self {
            key,
            counter: nonce.wrapping_add(1),
            keystream: Vec::new(),
            used: 0,
        }
    }

    fn next_u32(&mut self) -> u32 {
        // AES is a lot faster on many blocks at once.
        if self.used == self.keystream.len() {
            let zeros = [0; 16 * KEYSTREAM_BLOCKS];
            self.keystream = aes128ctr::encrypt(zeros, &self.key, self.counter.to_be_bytes());
            self.counter = self.counter.wrapping_add(KEYSTREAM_BLOCKS as u128);
            self.used = 0;
        }
        let bytes = self.keystream[self.used..].first_chunk().unwrap();
        self.used += bytes.len();
        u32::from_be_bytes(*bytes)
    }

    /// A number below `bound`, without modulo bias.
    fn uniform(&mut self, bound: u32) -> usize {
        let threshold = bound.wrapping_neg() % bound;
        loop {
            let product = u64::from(self.next_u32()) * u64::from(bound);
            if product as u32 >= threshold {
                return (product >> 32) as usize;
            }
        }
    }
}

fn key_and_nonce<'js>(ctx: &Ctx<'js>, material: &Bytes<'js>) -> Result<([u8; 16], u128)> {
    let (key, nonce) = view(material).split_at_checked(16).unwrap_or_default();
    Ok((block(ctx, key)?, u128::from_be_bytes(block(ctx, nonce)?)))
}

/// Returns the S-boxes one after the other, each followed by its inverse.
pub fn sboxes<'js>(
    ctx: Ctx<'js>,
    radix: usize,
    count: usize,
    material: Bytes<'js>,
) -> Result<Bytes<'js>> {
    let (key, nonce) = key_and_nonce(&ctx, &material)?;
    let mut prng = Prng::new(key, nonce);
    let mut tables = vec![0; 2 * radix * count];
    for tables in tables.chunks_exact_mut(2 * radix) {
        let (sbox, inverse) = tables.split_at_mut(radix);
        for (i, value) in sbox.iter_mut().enumerate() {
            *value = i as u8;
        }
        for i in (1..radix).rev() {
            sbox.swap(i, prng.uniform(i as u32 + 1));
        }
        for (i, value) in sbox.iter().enumerate() {
            inverse[usize::from(*value)] = i as u8;
        }
    }
    TypedArray::new(ctx, tables)
}

/// Returns which of the 256 S-boxes each layer uses.
pub fn sequence<'js>(ctx: Ctx<'js>, layers: usize, material: Bytes<'js>) -> Result<Bytes<'js>> {
    let (key, nonce) = key_and_nonce(&ctx, &material)?;
    let mut prng = Prng::new(key, nonce & !0xffff);
    let indexes: Vec<u8> = (0..layers).map(|_| (prng.next_u32() >> 24) as u8).collect();
    TypedArray::new(ctx, indexes)
}

pub fn encrypt<'js>(
    ctx: Ctx<'js>,
    sboxes: Bytes<'js>,
    sequence: Bytes<'js>,
    input: Bytes<'js>,
    radix: usize,
    dist1: usize,
    dist2: usize,
) -> Result<Bytes<'js>> {
    let sboxes = view(&sboxes);
    let mut data = view(&input).to_vec();
    let last = data.len() - 1;
    for &index in view(&sequence) {
        let sbox = &sboxes[2 * radix * usize::from(index)..][..radix];
        let at = |i: usize| usize::from(data[i]);
        let mut value = usize::from(sbox[(at(0) + at(last + 1 - dist2)) % radix]);
        if dist1 > 0 {
            value = (value + radix - at(dist1)) % radix;
        }
        data.copy_within(1.., 0);
        data[last] = sbox[value];
    }
    TypedArray::new(ctx, data)
}

pub fn decrypt<'js>(
    ctx: Ctx<'js>,
    sboxes: Bytes<'js>,
    sequence: Bytes<'js>,
    input: Bytes<'js>,
    radix: usize,
    dist1: usize,
    dist2: usize,
) -> Result<Bytes<'js>> {
    let sboxes = view(&sboxes);
    let mut data = view(&input).to_vec();
    let last = data.len() - 1;
    for &index in view(&sequence).iter().rev() {
        let inverse = &sboxes[2 * radix * usize::from(index) + radix..][..radix];
        let at = |i: usize| usize::from(data[i]);
        let mut value = usize::from(inverse[at(last)]);
        if dist1 > 0 {
            value = (value + at(dist1 - 1)) % radix;
        }
        let value = usize::from(inverse[value]) + radix - at(last - dist2);
        data.copy_within(..last, 1);
        data[0] = (value % radix) as u8;
    }
    TypedArray::new(ctx, data)
}
