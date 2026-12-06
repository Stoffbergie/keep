use anyhow::{anyhow, bail, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use bytes::{Buf, Bytes, BytesMut};
use futures_util::{stream, Stream, StreamExt};
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM, NONCE_LEN};
use ring::rand::{SecureRandom, SystemRandom};
use std::collections::VecDeque;
use std::io;
use std::ops::Range;

const KEY_LEN: usize = 32;
const MAGIC: &[u8] = b"keep-v2\n";
const PREFIX_LEN: usize = 7;
pub const HEADER_LEN: usize = MAGIC.len() + PREFIX_LEN;
pub const TAG_LEN: usize = 16;
pub const CHUNK_SIZE: usize = 1024 * 1024;
const SEALED_CHUNK_SIZE: usize = CHUNK_SIZE + TAG_LEN;

pub struct Sealer {
    key: LessSafeKey,
    prefix: [u8; PREFIX_LEN],
    plain_size: u64,
}

struct Sealing<S> {
    chunks: S,
    key: LessSafeKey,
    prefix: [u8; PREFIX_LEN],
    buffer: VecDeque<u8>,
    index: u64,
    ended: bool,
    finished: bool,
}

struct Opening<S> {
    chunks: S,
    key: LessSafeKey,
    buffer: BytesMut,
    prefix: Option<[u8; PREFIX_LEN]>,
    index: u64,
    ended: bool,
    finished: bool,
}

pub fn new_key() -> Result<String> {
    let mut key = [0u8; KEY_LEN];
    SystemRandom::new()
        .fill(&mut key)
        .map_err(|_| anyhow!("could not generate a key"))?;
    Ok(URL_SAFE_NO_PAD.encode(key))
}

pub fn encrypt_name(name: &str, key: &str) -> Result<String> {
    let mut nonce = [0u8; NONCE_LEN];
    SystemRandom::new()
        .fill(&mut nonce)
        .map_err(|_| anyhow!("could not generate a nonce"))?;

    let mut sealed = Vec::with_capacity(NONCE_LEN + name.len() + TAG_LEN);
    sealed.extend_from_slice(&nonce);
    sealed.extend_from_slice(name.as_bytes());
    let tag = cipher(key)?
        .seal_in_place_separate_tag(
            Nonce::assume_unique_for_key(nonce),
            Aad::empty(),
            &mut sealed[NONCE_LEN..],
        )
        .map_err(|_| anyhow!("encryption failed"))?;
    sealed.extend_from_slice(tag.as_ref());
    Ok(URL_SAFE_NO_PAD.encode(sealed))
}

fn decrypt(mut sealed: BytesMut, key: &LessSafeKey) -> Result<Bytes> {
    let length = decrypt_in_place(&mut sealed, key)?;
    sealed.advance(NONCE_LEN);
    sealed.truncate(length);
    Ok(sealed.freeze())
}

fn decrypt_in_place(sealed: &mut [u8], key: &LessSafeKey) -> Result<usize> {
    if sealed.len() < NONCE_LEN {
        bail!("this file is not encrypted");
    }
    let nonce = Nonce::try_assume_unique_for_key(&sealed[..NONCE_LEN])
        .map_err(|_| anyhow!("this file is not encrypted"))?;
    let length = key
        .open_in_place(nonce, Aad::empty(), &mut sealed[NONCE_LEN..])
        .map_err(|_| anyhow!("could not decrypt, check that the link is complete"))?
        .len();
    Ok(length)
}

pub fn decrypt_name(sealed: &str, key: &LessSafeKey) -> Result<String> {
    let mut sealed = URL_SAFE_NO_PAD
        .decode(sealed)
        .map_err(|_| anyhow!("the stored filename is not encrypted"))?;
    let length = decrypt_in_place(&mut sealed, key)?;
    sealed.copy_within(NONCE_LEN..NONCE_LEN + length, 0);
    sealed.truncate(length);
    Ok(match String::from_utf8(sealed) {
        Ok(name) => name,
        Err(error) => String::from_utf8_lossy(error.as_bytes()).into_owned(),
    })
}

pub fn decrypt_stream(
    chunks: impl Stream<Item = Result<Bytes>> + Unpin,
    key: LessSafeKey,
) -> impl Stream<Item = Result<Bytes>> {
    let opening = Opening {
        chunks,
        key,
        buffer: BytesMut::new(),
        prefix: None,
        index: 0,
        ended: false,
        finished: false,
    };
    stream::try_unfold(opening, |mut opening| async move {
        let plain = opening.next().await?;
        Ok(plain.map(|plain| (plain, opening)))
    })
}

pub fn encrypt_stream(
    chunks: impl Stream<Item = io::Result<Bytes>> + Unpin,
    key: &str,
) -> Result<impl Stream<Item = io::Result<Bytes>>> {
    let sealing = Sealing {
        chunks,
        key: cipher(key)?,
        prefix: random_prefix()?,
        buffer: VecDeque::new(),
        index: 0,
        ended: false,
        finished: false,
    };
    Ok(stream::try_unfold(sealing, |mut sealing| async move {
        let sealed = sealing.next().await?;
        Ok(sealed.map(|sealed| (sealed, sealing)))
    }))
}

impl Sealer {
    pub fn new(key: &str, plain_size: u64) -> Result<Self> {
        Ok(Sealer {
            key: cipher(key)?,
            prefix: random_prefix()?,
            plain_size,
        })
    }

    pub fn sealed_size(&self) -> u64 {
        HEADER_LEN as u64 + self.plain_size + self.chunk_count() * TAG_LEN as u64
    }

    pub fn chunks_between(&self, start: u64, end: u64) -> Range<u64> {
        let first = start.saturating_sub(HEADER_LEN as u64) / SEALED_CHUNK_SIZE as u64;
        let last = (end - 1).saturating_sub(HEADER_LEN as u64) / SEALED_CHUNK_SIZE as u64;
        first..last + 1
    }

    pub fn plain_range(&self, index: u64) -> (u64, u64) {
        let offset = index * CHUNK_SIZE as u64;
        (offset, (CHUNK_SIZE as u64).min(self.plain_size - offset))
    }

    pub fn sealed_offset(&self, index: u64) -> u64 {
        match index {
            0 => 0,
            _ => HEADER_LEN as u64 + index * SEALED_CHUNK_SIZE as u64,
        }
    }

    pub fn seal(&self, index: u64, chunk: Vec<u8>) -> Result<Bytes> {
        let last = index + 1 == self.chunk_count();
        seal_chunk(&self.key, &self.prefix, index, chunk, last)
    }

    fn chunk_count(&self) -> u64 {
        self.plain_size.div_ceil(CHUNK_SIZE as u64).max(1)
    }
}

impl<S: Stream<Item = io::Result<Bytes>> + Unpin> Sealing<S> {
    async fn next(&mut self) -> io::Result<Option<Bytes>> {
        if self.finished {
            return Ok(None);
        }
        while !self.ended && self.buffer.len() <= CHUNK_SIZE {
            match self.chunks.next().await {
                Some(chunk) => self.buffer.extend(chunk?.iter()),
                None => self.ended = true,
            }
        }
        let last = self.buffer.len() <= CHUNK_SIZE;
        let length = self.buffer.len().min(CHUNK_SIZE);
        let header_length = if self.index == 0 { HEADER_LEN } else { 0 };
        let mut chunk = Vec::with_capacity(length + TAG_LEN + header_length);
        chunk.resize(header_length, 0);
        let (front, back) = self.buffer.as_slices();
        let first_length = length.min(front.len());
        chunk.extend_from_slice(&front[..first_length]);
        chunk.extend_from_slice(&back[..length - first_length]);
        self.buffer.drain(..length);
        let sealed = seal_chunk(&self.key, &self.prefix, self.index, chunk, last)
            .map_err(io::Error::other)?;
        self.index += 1;
        self.finished = last;
        Ok(Some(sealed))
    }
}

impl<S: Stream<Item = Result<Bytes>> + Unpin> Opening<S> {
    async fn next(&mut self) -> Result<Option<Bytes>> {
        if self.finished {
            return Ok(None);
        }
        let prefix = match self.prefix {
            Some(prefix) => prefix,
            None => {
                self.fill(HEADER_LEN).await?;
                if self.buffer.len() < HEADER_LEN || !self.buffer.starts_with(MAGIC) {
                    self.fill(usize::MAX).await?;
                    self.finished = true;
                    return decrypt(self.buffer.split(), &self.key).map(Some);
                }
                let mut prefix = [0u8; PREFIX_LEN];
                prefix.copy_from_slice(&self.buffer[MAGIC.len()..HEADER_LEN]);
                self.buffer.advance(HEADER_LEN);
                self.prefix = Some(prefix);
                prefix
            }
        };

        self.fill(SEALED_CHUNK_SIZE + 1).await?;
        let last = self.buffer.len() <= SEALED_CHUNK_SIZE;
        let length = self.buffer.len().min(SEALED_CHUNK_SIZE);
        let mut chunk = self.buffer.split_to(length);
        let plain_length = self
            .key
            .open_in_place(
                chunk_nonce(&prefix, self.index, last),
                Aad::empty(),
                &mut chunk,
            )
            .map_err(|_| anyhow!("could not decrypt, check that the link is complete"))?
            .len();
        chunk.truncate(plain_length);
        self.index += 1;
        self.finished = last;
        Ok(Some(chunk.freeze()))
    }

    async fn fill(&mut self, wanted: usize) -> Result<()> {
        while !self.ended && self.buffer.len() < wanted {
            match self.chunks.next().await {
                Some(chunk) => self.buffer.extend_from_slice(&chunk?),
                None => self.ended = true,
            }
        }
        Ok(())
    }
}

fn seal_chunk(
    key: &LessSafeKey,
    prefix: &[u8; PREFIX_LEN],
    index: u64,
    mut chunk: Vec<u8>,
    last: bool,
) -> Result<Bytes> {
    let header_length = if index == 0 { HEADER_LEN } else { 0 };
    if index == 0 {
        chunk[..MAGIC.len()].copy_from_slice(MAGIC);
        chunk[MAGIC.len()..HEADER_LEN].copy_from_slice(prefix);
    }
    let tag = key
        .seal_in_place_separate_tag(
            chunk_nonce(prefix, index, last),
            Aad::empty(),
            &mut chunk[header_length..],
        )
        .map_err(|_| anyhow!("encryption failed"))?;
    chunk.extend_from_slice(tag.as_ref());
    Ok(chunk.into())
}

fn random_prefix() -> Result<[u8; PREFIX_LEN]> {
    let mut prefix = [0u8; PREFIX_LEN];
    SystemRandom::new()
        .fill(&mut prefix)
        .map_err(|_| anyhow!("could not generate a nonce"))?;
    Ok(prefix)
}

fn chunk_nonce(prefix: &[u8; PREFIX_LEN], index: u64, last: bool) -> Nonce {
    let mut nonce = [0u8; NONCE_LEN];
    nonce[..PREFIX_LEN].copy_from_slice(prefix);
    nonce[PREFIX_LEN..NONCE_LEN - 1].copy_from_slice(&(index as u32).to_be_bytes());
    nonce[NONCE_LEN - 1] = u8::from(last);
    Nonce::assume_unique_for_key(nonce)
}

pub fn cipher(key: &str) -> Result<LessSafeKey> {
    let mut decoded = [0; KEY_LEN.next_multiple_of(3)];
    let length = URL_SAFE_NO_PAD
        .decode_slice(key, &mut decoded)
        .map_err(|_| anyhow!("the key in the link is not valid"))?;
    let key = UnboundKey::new(&AES_256_GCM, &decoded[..length])
        .map_err(|_| anyhow!("the key in the link is not valid"))?;
    Ok(LessSafeKey::new(key))
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::TryStreamExt;
    use proptest::prelude::*;
    use std::future::Future;

    fn run<T>(future: impl Future<Output = T>) -> T {
        tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap()
            .block_on(future)
    }

    fn plain_size() -> impl Strategy<Value = usize> {
        prop_oneof![
            0..64usize,
            CHUNK_SIZE - 2..CHUNK_SIZE + 3,
            2 * CHUNK_SIZE - 2..2 * CHUNK_SIZE + 3,
        ]
    }

    fn plain(size: usize, seed: u64) -> Vec<u8> {
        (0..size as u64)
            .map(|index| (index.wrapping_mul(seed | 1) >> 3) as u8)
            .collect()
    }

    fn pieces(bytes: &[u8], cuts: &[usize]) -> Vec<Bytes> {
        let mut pieces = Vec::new();
        let mut offset = 0;
        for cut in cuts.iter().cycle() {
            if offset >= bytes.len() {
                break;
            }
            let end = (offset + cut).min(bytes.len());
            pieces.push(Bytes::copy_from_slice(&bytes[offset..end]));
            offset = end;
        }
        pieces
    }

    fn cuts() -> impl Strategy<Value = Vec<usize>> {
        prop::collection::vec(1..3 * CHUNK_SIZE, 1..6)
    }

    fn seal_all(plain: &[u8], cuts: &[usize], key: &str) -> Vec<u8> {
        let chunks = stream::iter(pieces(plain, cuts).into_iter().map(Ok));
        let sealed: Vec<Bytes> = run(encrypt_stream(chunks, key).unwrap().try_collect()).unwrap();
        sealed.concat()
    }

    fn open_all(sealed: &[u8], cuts: &[usize], key: &str) -> Result<Vec<u8>> {
        let chunks = stream::iter(pieces(sealed, cuts).into_iter().map(Ok));
        let opened: Vec<Bytes> = run(decrypt_stream(chunks, cipher(key)?).try_collect())?;
        Ok(opened.concat())
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(24))]

        #[test]
        fn streams_decrypt_to_the_original_bytes(size in plain_size(), seed: u64, plain_cuts in cuts(), sealed_cuts in cuts()) {
            let key = new_key().unwrap();
            let original = plain(size, seed);
            let sealed = seal_all(&original, &plain_cuts, &key);
            prop_assert_eq!(sealed.len() as u64, Sealer::new(&key, size as u64).unwrap().sealed_size());
            prop_assert_eq!(open_all(&sealed, &sealed_cuts, &key).unwrap(), original);
        }

        #[test]
        fn upload_parts_decrypt_like_one_stream(size in plain_size(), seed: u64, sealed_cuts in cuts()) {
            let key = new_key().unwrap();
            let original = plain(size, seed);
            let sealer = Sealer::new(&key, size as u64).unwrap();
            let mut sealed = Vec::new();
            for index in 0..sealer.chunk_count() {
                let (offset, length) = sealer.plain_range(index);
                let header_length = if index == 0 { HEADER_LEN } else { 0 };
                let mut chunk = vec![0; header_length];
                chunk.extend_from_slice(&original[offset as usize..(offset + length) as usize]);
                prop_assert_eq!(sealed.len() as u64, sealer.sealed_offset(index));
                sealed.extend_from_slice(&sealer.seal(index, chunk).unwrap());
            }
            prop_assert_eq!(sealed.len() as u64, sealer.sealed_size());
            prop_assert_eq!(open_all(&sealed, &sealed_cuts, &key).unwrap(), original);
        }

        #[test]
        fn changed_or_shortened_files_are_refused(size in plain_size(), seed: u64, position: prop::sample::Index, shorten: bool) {
            let key = new_key().unwrap();
            let mut sealed = seal_all(&plain(size, seed), &[CHUNK_SIZE], &key);
            let index = position.index(sealed.len());
            if shorten {
                sealed.truncate(index);
            } else {
                sealed[index] ^= 1;
            }
            prop_assert!(open_all(&sealed, &[CHUNK_SIZE], &key).is_err());
        }

        #[test]
        fn names_decrypt_to_the_original_name(characters in prop::collection::vec(any::<char>(), 0..80)) {
            let key = new_key().unwrap();
            let name = String::from_iter(characters);
            let sealed = encrypt_name(&name, &key).unwrap();
            prop_assert_eq!(decrypt_name(&sealed, &cipher(&key).unwrap()).unwrap(), name);
        }
    }

    proptest! {
        #[test]
        fn upload_ranges_cover_the_chunks_they_need(plain_size in 0u64..1 << 40, start in any::<prop::sample::Index>(), length in any::<prop::sample::Index>()) {
            let sealer = Sealer { key: cipher(&new_key().unwrap()).unwrap(), prefix: [0; PREFIX_LEN], plain_size };
            let total = sealer.sealed_size() as usize;
            let start = start.index(total) as u64;
            let end = start + 1 + length.index(total - start as usize) as u64;
            let chunks = sealer.chunks_between(start, end);
            prop_assert!(chunks.end <= sealer.chunk_count());
            prop_assert!(sealer.sealed_offset(chunks.start) <= start);
            let last = chunks.end - 1;
            let header_length = if last == 0 { HEADER_LEN as u64 } else { 0 };
            let last_end = sealer.sealed_offset(last) + header_length + sealer.plain_range(last).1 + TAG_LEN as u64;
            prop_assert!(end <= last_end);
        }
    }
}
