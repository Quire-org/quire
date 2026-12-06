//! Find's downloads, held encrypted until Import has them. A picture fetched from a platform waits
//! in this computer's cache while Import looks for duplicates and the reader chooses where it goes;
//! nothing of it is written there in the clear. The key is made when the app starts and kept only in
//! its memory: what a crash or a quit leaves behind can't be read by anyone, the app included, and is
//! cleared on the next start.
//!
//! The vault's layout (see vault.rs), with a key of its own: a header (magic, a random nonce base,
//! the length in the clear), then 64 KiB chunks each sealed on its own (XChaCha20-Poly1305, nonce =
//! base || chunk index), so any range can be read without the rest.

use quire_crypto::Cipher;
use rand::RngCore;
use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

const MAGIC: &[u8; 4] = b"QST1";
const CHUNK: usize = 64 * 1024;
const TAG: usize = 16;
const HEADER: usize = 4 + 20 + 8;

/// Where the downloads wait: the only place a staged file is read from.
static DIR: OnceLock<PathBuf> = OnceLock::new();

fn key() -> &'static [u8; 32] {
    static KEY: OnceLock<[u8; 32]> = OnceLock::new();
    KEY.get_or_init(|| {
        let mut k = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut k);
        k
    })
}

fn nonce(base: &[u8], i: u32) -> [u8; 24] {
    let mut n = [0u8; 24];
    n[..20].copy_from_slice(base);
    n[20..].copy_from_slice(&i.to_le_bytes());
    n
}

/// The downloads' folder, known from the start; what an earlier run left there goes, unreadable now.
pub fn set_dir(dir: PathBuf) {
    let _ = fs::remove_dir_all(&dir);
    let _ = DIR.set(dir);
}

/// Whether `p` is one of the downloads (inside their folder, not reached through `..`).
pub fn is_staged(p: &Path) -> bool {
    DIR.get().is_some_and(|d| p.starts_with(d) && !p.components().any(|c| matches!(c, std::path::Component::ParentDir)))
}

/// Writes a file sealed as it comes; `finish` makes it whole (the length in the header). One not
/// finished is a `.part` that goes.
pub struct Writer {
    out: fs::File,
    part: PathBuf,
    dest: PathBuf,
    base: [u8; 20],
    buf: Vec<u8>,
    index: u32,
    size: u64,
    cipher: Cipher,
}

impl Writer {
    pub fn create(dest: &Path) -> Result<Writer, String> {
        let part = dest.with_extension("part");
        let mut out = fs::File::create(&part).map_err(|e| e.to_string())?;
        let mut base = [0u8; 20];
        rand::rngs::OsRng.fill_bytes(&mut base);
        out.write_all(MAGIC).and_then(|_| out.write_all(&base)).and_then(|_| out.write_all(&0u64.to_le_bytes())).map_err(|e| e.to_string())?;
        Ok(Writer { out, part, dest: dest.to_path_buf(), base, buf: Vec::with_capacity(CHUNK), index: 0, size: 0, cipher: Cipher::new(key()) })
    }

    fn seal(&mut self) -> std::io::Result<()> {
        let ct = self.cipher.encrypt(&nonce(&self.base, self.index), &self.buf, &[]).map_err(|_| std::io::Error::other("couldn't encrypt"))?;
        self.out.write_all(&ct)?;
        self.size += self.buf.len() as u64;
        self.index += 1;
        self.buf.clear();
        Ok(())
    }

    /// The last chunk sealed, the length written, the file in its place. How long it is in the clear.
    pub fn finish(mut self) -> Result<u64, String> {
        let done = (|| -> std::io::Result<u64> {
            // An empty file still has one (empty) chunk, as the vault's do.
            if !self.buf.is_empty() || self.index == 0 {
                self.seal()?;
            }
            self.out.seek(SeekFrom::Start((MAGIC.len() + 20) as u64))?;
            self.out.write_all(&self.size.to_le_bytes())?;
            self.out.flush()?;
            fs::rename(&self.part, &self.dest)?;
            Ok(self.size)
        })();
        done.map_err(|e| {
            let _ = fs::remove_file(&self.part);
            e.to_string()
        })
    }

    /// Given up on (stopped, failed): nothing of it left.
    pub fn discard(self) {
        let _ = fs::remove_file(&self.part);
    }
}

impl Write for Writer {
    fn write(&mut self, mut data: &[u8]) -> std::io::Result<usize> {
        let n = data.len();
        while !data.is_empty() {
            let take = (CHUNK - self.buf.len()).min(data.len());
            self.buf.extend_from_slice(&data[..take]);
            data = &data[take..];
            if self.buf.len() == CHUNK {
                self.seal()?;
            }
        }
        Ok(n)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// A file sealed whole from `src` (one made in the clear for a moment, an animation's video): the
/// clear one goes.
pub fn seal_file(src: &Path, dest: &Path) -> Result<u64, String> {
    let mut w = Writer::create(dest)?;
    let copied = fs::File::open(src).and_then(|mut f| std::io::copy(&mut f, &mut w));
    let _ = fs::remove_file(src);
    match copied {
        Ok(_) => w.finish(),
        Err(e) => {
            w.discard();
            Err(e.to_string())
        }
    }
}

/// A staged file opened: its length in the clear, ready to read.
pub struct Staged {
    f: fs::File,
    base: [u8; 20],
    size: u64,
    cipher: Cipher,
}

impl Staged {
    pub fn open(p: &Path) -> Result<Staged, String> {
        if !is_staged(p) {
            return Err("not one of Find's downloads".into());
        }
        let mut f = fs::File::open(p).map_err(|e| e.to_string())?;
        let mut head = [0u8; HEADER];
        f.read_exact(&mut head).map_err(|e| e.to_string())?;
        if &head[..4] != MAGIC {
            return Err("not one of Find's downloads".into());
        }
        let mut base = [0u8; 20];
        base.copy_from_slice(&head[4..24]);
        let size = u64::from_le_bytes(head[24..32].try_into().unwrap_or_default());
        // The length it says is the length it has: one cut short or written over is refused here,
        // not trusted for how much to read (and to make room for).
        let sealed = HEADER as u64 + size + TAG as u64 * size.div_ceil(CHUNK as u64).max(1);
        if size > u64::MAX / 2 || f.metadata().map(|m| m.len()).ok() != Some(sealed) {
            return Err("a download is damaged".into());
        }
        Ok(Staged { f, base, size, cipher: Cipher::new(key()) })
    }

    pub fn size(&self) -> u64 {
        self.size
    }

    /// `[start, end)` in the clear.
    pub fn read_range(&mut self, start: u64, end: u64) -> Result<Vec<u8>, String> {
        let end = end.min(self.size);
        if start >= end {
            return Ok(vec![]);
        }
        let first = start / CHUNK as u64;
        let last = (end - 1) / CHUNK as u64;
        let mut out = Vec::with_capacity((end - start) as usize);
        let mut buf = vec![0u8; CHUNK + TAG];
        for i in first..=last {
            let len = (self.size - i * CHUNK as u64).min(CHUNK as u64) as usize;
            self.f.seek(SeekFrom::Start(HEADER as u64 + i * (CHUNK + TAG) as u64)).map_err(|e| e.to_string())?;
            self.f.read_exact(&mut buf[..len + TAG]).map_err(|e| e.to_string())?;
            let plain = self.cipher.decrypt(&nonce(&self.base, i as u32), &buf[..len + TAG], &[]).map_err(|_| "a download is damaged".to_string())?;
            let cs = i * CHUNK as u64;
            let a = start.saturating_sub(cs) as usize;
            let b = (end - cs).min(plain.len() as u64) as usize;
            out.extend_from_slice(&plain[a..b]);
        }
        Ok(out)
    }

    /// The whole of it in the clear, in order.
    pub fn reader(self) -> Reader {
        Reader { at: 0, staged: self, pending: Vec::new(), offset: 0 }
    }
}

/// A staged file read through from the start.
pub struct Reader {
    staged: Staged,
    at: u64,
    pending: Vec<u8>,
    offset: usize,
}

impl Read for Reader {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        if self.offset == self.pending.len() {
            if self.at >= self.staged.size {
                return Ok(0);
            }
            let end = (self.at + CHUNK as u64).min(self.staged.size);
            self.pending = self.staged.read_range(self.at, end).map_err(std::io::Error::other)?;
            self.offset = 0;
            self.at = end;
        }
        let n = out.len().min(self.pending.len() - self.offset);
        out[..n].copy_from_slice(&self.pending[self.offset..self.offset + n]);
        self.offset += n;
        Ok(n)
    }
}

/// The length of a file as it is used: a download's in the clear, any other's as it is.
pub fn size_of(p: &Path) -> Option<u64> {
    if is_staged(p) { Staged::open(p).ok().map(|s| s.size()) } else { fs::metadata(p).ok().map(|m| m.len()) }
}

/// A file opened to read: a download through its key, any other as it is.
pub fn open(p: &Path) -> Result<Box<dyn Read + Send>, String> {
    if is_staged(p) { Ok(Box::new(Staged::open(p)?.reader())) } else { Ok(Box::new(fs::File::open(p).map_err(|e| e.to_string())?)) }
}

/// The whole of a download in the clear (a picture shown in Import's review, an animation's frames).
pub fn read_all(p: &Path) -> Result<Vec<u8>, String> {
    let mut s = Staged::open(p)?;
    let n = s.size();
    s.read_range(0, n)
}

/// The downloads' folder for tests, set once for all of them (each works in a folder of its own in it).
#[cfg(test)]
pub fn test_dir(name: &str) -> PathBuf {
    static INIT: OnceLock<()> = OnceLock::new();
    INIT.get_or_init(|| set_dir(std::env::temp_dir().join(format!("quire-staged-{}", std::process::id()))));
    let d = DIR.get().expect("set above").join(name);
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(&d).unwrap();
    d
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_download_is_never_on_disk_in_the_clear_and_reads_back_whole() {
        let dir = test_dir("whole");
        let plain: Vec<u8> = (0..(CHUNK * 3 + 1234)).map(|i| (i % 251) as u8).chain(b"SECRET-PICTURE".iter().copied()).collect();
        let p = dir.join("001.jpg");
        let mut w = Writer::create(&p).unwrap();
        for piece in plain.chunks(7_000) {
            w.write_all(piece).unwrap();
        }
        assert_eq!(w.finish().unwrap(), plain.len() as u64);
        let on_disk = fs::read(&p).unwrap();
        assert!(!on_disk.windows(14).any(|x| x == b"SECRET-PICTURE"));
        assert_eq!(size_of(&p), Some(plain.len() as u64));
        assert_eq!(read_all(&p).unwrap(), plain);
        let mut back = Vec::new();
        open(&p).unwrap().read_to_end(&mut back).unwrap();
        assert_eq!(back, plain);
        assert_eq!(Staged::open(&p).unwrap().read_range(CHUNK as u64 - 3, CHUNK as u64 + 5).unwrap(), plain[CHUNK - 3..CHUNK + 5]);
        // An empty one, and one sealed from a file made in the clear for a moment.
        let e = dir.join("empty.png");
        Writer::create(&e).unwrap().finish().unwrap();
        assert_eq!(read_all(&e).unwrap(), Vec::<u8>::new());
        let clear = dir.join("anim.mp4.tmp");
        fs::write(&clear, b"a video").unwrap();
        seal_file(&clear, &dir.join("anim.mp4")).unwrap();
        assert!(!clear.exists());
        assert_eq!(read_all(&dir.join("anim.mp4")).unwrap(), b"a video");
        // One whose length was changed is refused, not read by it.
        let mut bytes = fs::read(&p).unwrap();
        bytes[24..32].copy_from_slice(&(1u64 << 40).to_le_bytes());
        fs::write(dir.join("lies.jpg"), &bytes).unwrap();
        assert!(Staged::open(&dir.join("lies.jpg")).is_err());
        // Nothing outside the downloads is read as one.
        assert!(Staged::open(&std::env::temp_dir().join("elsewhere.jpg")).is_err());
        assert!(!is_staged(&dir.join("../elsewhere.jpg")));
        fs::remove_dir_all(&dir).unwrap();
    }
}
