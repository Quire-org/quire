//! Fingerprints for duplicate detection.
//!
//! * `file_fingerprint`: cheap content hash (size + head/middle/tail chunks) to
//!   catch byte-identical copies of any file, including large videos.
//! * `image_hash`: perceptual hashes (pHash via DCT, dHash via gradients) of a
//!   downscaled grayscale rendition, so re-encoded, resized or slightly edited
//!   images still match. RAW files are hashed through their embedded preview.

use image::imageops::FilterType;
use image::{DynamicImage, GenericImageView};
use serde::Serialize;
use std::fs::File;
use std::hash::{Hash, Hasher};
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageHash {
    /// 64-bit hashes as 16 hex chars (JSON numbers cannot hold 64 bits).
    pub phash: String,
    /// pHash of each quarter of the picture (top-left, top-right, bottom-left, bottom-right): a local
    /// edit (a part painted over, a watermark) changes one or two of them and leaves the rest alike.
    #[serde(default)]
    pub quads: Vec<String>,
    pub dhash: String,
    /// How much of the picture is in each colour (see `colours`): two frames of a burst share them
    /// even when the subject moved or each was cropped its own way, which the pHash doesn't forgive.
    pub colour: String,
    pub width: u32,
    pub height: u32,
}

const CHUNK: usize = 1024 * 1024;

pub fn file_fingerprint(path: &Path) -> Result<String, String> {
    let (size, read_at) = file_reader(path)?;
    fingerprint_with(size, read_at)
}

/// A way to read a file at any offset: as much as fits the buffer, less only at its end.
pub type ReadAt<'a> = Box<dyn FnMut(u64, &mut [u8]) -> Result<usize, String> + 'a>;

/// A file's size, and a way to read it at any offset.
pub fn file_reader(path: &Path) -> Result<(u64, ReadAt<'static>), String> {
    let mut f = File::open(path).map_err(|e| format!("read {}: {e}", path.display()))?;
    let size = f.metadata().map_err(|e| e.to_string())?.len();
    Ok((size, Box::new(move |off, buf: &mut [u8]| {
        f.seek(SeekFrom::Start(off)).map_err(|e| e.to_string())?;
        let mut read = 0;
        while read < buf.len() {
            let n = f.read(&mut buf[read..]).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            read += n;
        }
        Ok(read)
    })))
}

/// Whether two files hold the same bytes, every one of them compared (not a fingerprint's samples).
pub fn same_files(a: &Path, b: &Path) -> Result<bool, String> {
    let (size_a, read_a) = file_reader(a)?;
    let (size_b, read_b) = file_reader(b)?;
    same_bytes_with((size_a, read_a), (size_b, read_b))
}

/// Whether two random-access sources (size, read at an offset) hold the same bytes, read through side
/// by side a piece at a time.
pub fn same_bytes_with(a: (u64, impl FnMut(u64, &mut [u8]) -> Result<usize, String>), b: (u64, impl FnMut(u64, &mut [u8]) -> Result<usize, String>)) -> Result<bool, String> {
    let ((size, mut read_a), (size_b, mut read_b)) = (a, b);
    if size != size_b {
        return Ok(false);
    }
    let (mut x, mut y) = (vec![0u8; CHUNK], vec![0u8; CHUNK]);
    let mut off = 0;
    while off < size {
        let want = CHUNK.min((size - off) as usize);
        let (n, m) = (read_a(off, &mut x[..want])?, read_b(off, &mut y[..want])?);
        if n != want || m != want {
            return Err("the file changed size while it was read".into());
        }
        if x[..n] != y[..n] {
            return Ok(false);
        }
        off += n as u64;
    }
    Ok(true)
}

/// Fingerprint over any random-access source: size + hashed head, middle and tail chunks.
pub fn fingerprint_with(size: u64, mut read_at: impl FnMut(u64, &mut [u8]) -> Result<usize, String>) -> Result<String, String> {
    // SipHash-1-3 with zero keys: what the standard library's `DefaultHasher` was when these were first
    // stored on drives. Its algorithm may change between Rust releases; these values must not.
    let mut h = siphasher::sip::SipHasher13::new_with_keys(0, 0);
    size.hash(&mut h);
    let mut buf = vec![0u8; CHUNK];
    let offsets: Vec<u64> = if size <= 3 * CHUNK as u64 { vec![0] } else { vec![0, size / 2 - CHUNK as u64 / 2, size - CHUNK as u64] };
    for off in offsets {
        let n = read_at(off, &mut buf)?;
        buf[..n].hash(&mut h);
    }
    Ok(format!("{size:x}-{:016x}", h.finish()))
}

pub fn image_hash(path: &Path, is_raw: bool) -> Result<ImageHash, String> {
    let img = if is_raw {
        let bytes = crate::preview::embedded_jpeg(path)?;
        image::load_from_memory(&bytes).map_err(|e| e.to_string())?
    } else {
        image::ImageReader::open(path)
            .map_err(|e| e.to_string())?
            .with_guessed_format()
            .map_err(|e| e.to_string())?
            .decode()
            .map_err(|e| format!("decode: {e}"))?
    };
    Ok(hash_image(&img))
}

pub fn image_hash_bytes(bytes: &[u8], is_raw: bool) -> Result<ImageHash, String> {
    let img = if is_raw {
        image::load_from_memory(&crate::preview::embedded_jpeg_bytes(bytes)?).map_err(|e| e.to_string())?
    } else {
        image::load_from_memory(bytes).map_err(|e| format!("decode: {e}"))?
    };
    Ok(hash_image(&img))
}

fn hash_image(img: &DynamicImage) -> ImageHash {
    let (width, height) = img.dimensions();
    // One downscale of the picture, every hash from that: the hashes read 32 px and less, and a
    // 256 px copy keeps everything they look at while a 12-megapixel resize is done once, not five times.
    let img = if width.max(height) > 256 { img.resize(256, 256, FilterType::Triangle) } else { img.clone() };
    let (w, h) = (img.width(), img.height());
    let quads = [(0, 0), (w / 2, 0), (0, h / 2), (w / 2, h / 2)].iter().map(|&(x, y)| format!("{:016x}", phash(&img.crop_imm(x, y, w - w / 2, h - h / 2)))).collect();
    ImageHash { phash: format!("{:016x}", phash(&img)), quads, dhash: format!("{:016x}", dhash(&img)), colour: colours(&img), width, height }
}

/// Bins of the colour signature: hues, then saturations, then brightnesses.
const HUES: usize = 8;
const SATS: usize = 3;
const VALS: usize = 3;

/// The colour signature: the share of the picture in each of 8 hues × 3 saturations × 3 brightnesses,
/// one hex digit a bin (the square root of its share, 0 to 15, so small shares still count). The
/// webview's fallback (`colourOf` in lib/dupes.ts) makes the same.
fn colours(img: &DynamicImage) -> String {
    let rgb = img.to_rgb8();
    let mut bins = [0u64; HUES * SATS * VALS];
    for p in rgb.pixels() {
        let [r, g, b] = p.0;
        let (max, min) = (r.max(g).max(b) as i32, r.min(g).min(b) as i32);
        let span = max - min;
        let hue = if span == 0 {
            0.0
        } else if max == r as i32 {
            ((g as i32 - b as i32) as f64 / span as f64).rem_euclid(6.0)
        } else if max == g as i32 {
            (b as i32 - r as i32) as f64 / span as f64 + 2.0
        } else {
            (r as i32 - g as i32) as f64 / span as f64 + 4.0
        } / 6.0;
        let sat = if max == 0 { 0.0 } else { span as f64 / max as f64 };
        let val = max as f64 / 256.0;
        let at = |x: f64, n: usize| ((x * n as f64) as usize).min(n - 1);
        bins[at(hue, HUES) * SATS * VALS + at(sat, SATS) * VALS + at(val, VALS)] += 1;
    }
    let total = bins.iter().sum::<u64>().max(1) as f64;
    bins.iter().map(|&n| format!("{:x}", ((n as f64 / total).sqrt() * 15.0).round() as u8)).collect()
}

/// pHash: 32x32 grayscale -> DCT -> top-left 8x8 (minus DC) compared to median.
fn phash(img: &DynamicImage) -> u64 {
    const N: usize = 32;
    let small = img.resize_exact(N as u32, N as u32, FilterType::Triangle).to_luma8();
    let px: Vec<f64> = small.pixels().map(|p| p.0[0] as f64).collect();

    // Precompute cosine table.
    let mut cos = vec![0f64; N * N];
    for u in 0..N {
        for x in 0..N {
            cos[u * N + x] = (((2 * x + 1) as f64) * u as f64 * std::f64::consts::PI / (2.0 * N as f64)).cos();
        }
    }
    // Separable 2D DCT, only the 8x8 low-frequency block is needed.
    let mut rows = vec![0f64; N * 8];
    for y in 0..N {
        for u in 0..8 {
            let mut s = 0.0;
            for x in 0..N {
                s += px[y * N + x] * cos[u * N + x];
            }
            rows[y * 8 + u] = s;
        }
    }
    let mut dct = [0f64; 64];
    for v in 0..8 {
        for u in 0..8 {
            let mut s = 0.0;
            for y in 0..N {
                s += rows[y * 8 + u] * cos[v * N + y];
            }
            dct[v * 8 + u] = s;
        }
    }
    let mut vals: Vec<f64> = dct[1..].to_vec();
    vals.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let median = (vals[31] + vals[32]) / 2.0;
    let mut bits = 0u64;
    for (i, v) in dct.iter().enumerate().skip(1) {
        if *v > median {
            bits |= 1 << (63 - i);
        }
    }
    bits
}

/// dHash: 9x8 grayscale, bit = left pixel brighter than right neighbour.
fn dhash(img: &DynamicImage) -> u64 {
    let small = img.resize_exact(9, 8, FilterType::Triangle).to_luma8();
    let mut bits = 0u64;
    let mut i = 0;
    for y in 0..8 {
        for x in 0..8 {
            if small.get_pixel(x, y).0[0] > small.get_pixel(x + 1, y).0[0] {
                bits |= 1 << (63 - i);
            }
            i += 1;
        }
    }
    bits
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::ImageBuffer;

    /// Textured test image: deterministic pseudo-random 20x15 blocks, smoothed,
    /// so the DCT has real mid-frequency content like a photo.
    fn textured(w: u32, h: u32, seed: u32) -> DynamicImage {
        let mut cells = vec![0u8; 20 * 15];
        let mut x = seed.wrapping_mul(2654435761).wrapping_add(12345);
        for c in cells.iter_mut() {
            x ^= x << 13;
            x ^= x >> 17;
            x ^= x << 5;
            *c = (x >> 24) as u8;
        }
        let blocks = DynamicImage::ImageLuma8(
            ImageBuffer::from_fn(20, 15, |cx, cy| image::Luma([cells[(cy * 20 + cx) as usize]])),
        );
        blocks.resize_exact(w, h, FilterType::CatmullRom)
    }

    #[test]
    fn resized_copy_is_close_and_different_image_is_far() {
        let a = textured(400, 300, 1);
        let a_small = a.resize_exact(160, 120, FilterType::Lanczos3);
        let b = textured(400, 300, 2);
        let d_same = (phash(&a) ^ phash(&a_small)).count_ones();
        let d_diff = (phash(&a) ^ phash(&b)).count_ones();
        assert!(d_same <= 6, "resized copy distance {d_same}");
        assert!(d_diff > 12, "different image distance {d_diff}");
    }

    #[test]
    fn the_colour_signature_tells_colours_apart_and_keeps_to_72_bins() {
        let red = DynamicImage::ImageRgb8(ImageBuffer::from_pixel(40, 30, image::Rgb([200, 20, 20])));
        let blue = DynamicImage::ImageRgb8(ImageBuffer::from_pixel(40, 30, image::Rgb([20, 20, 200])));
        let (r, b) = (colours(&red), colours(&blue));
        assert_eq!(r.len(), 72);
        // All of it in one bin: that bin full, the rest empty; and not the same bin for blue.
        assert_eq!(r.chars().filter(|&c| c == 'f').count(), 1);
        assert_eq!(r.chars().filter(|&c| c == '0').count(), 71);
        assert_ne!(r, b);
        // Half red, half blue: two bins, each the square root of a half.
        let half = DynamicImage::ImageRgb8(ImageBuffer::from_fn(40, 30, |x, _| image::Rgb(if x < 20 { [200, 20, 20] } else { [20, 20, 200] })));
        assert_eq!(colours(&half).chars().filter(|&c| c == 'b').count(), 2);
    }

    #[test]
    fn fingerprint_matches_identical_bytes_only() {
        let d = std::env::temp_dir();
        let p1 = d.join(format!("ms-fp1-{}", std::process::id()));
        let p2 = d.join(format!("ms-fp2-{}", std::process::id()));
        let p3 = d.join(format!("ms-fp3-{}", std::process::id()));
        std::fs::write(&p1, vec![7u8; 5_000_000]).unwrap();
        std::fs::write(&p2, vec![7u8; 5_000_000]).unwrap();
        let mut v = vec![7u8; 5_000_000];
        v[2_500_000] = 8;
        std::fs::write(&p3, v).unwrap();
        assert_eq!(file_fingerprint(&p1).unwrap(), file_fingerprint(&p2).unwrap());
        assert_ne!(file_fingerprint(&p1).unwrap(), file_fingerprint(&p3).unwrap());
        assert!(same_files(&p1, &p2).unwrap());
        assert!(!same_files(&p1, &p3).unwrap());
        // A difference the fingerprint's samples miss (outside its three pieces) is still found.
        let p4 = d.join(format!("ms-fp4-{}", std::process::id()));
        let mut v = vec![7u8; 5_000_000];
        v[1_200_000] = 9;
        std::fs::write(&p4, v).unwrap();
        assert_eq!(file_fingerprint(&p1).unwrap(), file_fingerprint(&p4).unwrap(), "sampled: alike");
        assert!(!same_files(&p1, &p4).unwrap(), "every byte: not");
        assert!(same_files(&p1, &d.join("ms-fp-not-there")).is_err());
        for p in [p1, p2, p3, p4] {
            let _ = std::fs::remove_file(p);
        }
    }

    #[test]
    fn fingerprints_stay_what_is_stored_on_the_drive() {
        // Version links, kept originals' folder names and identities hold these: a hasher that changed
        // its algorithm would break every one of them. Small (one sample) and large (three).
        let small: Vec<u8> = (0..1000u32).map(|i| (i * 7 % 251) as u8).collect();
        let large: Vec<u8> = (0..4 * CHUNK as u32).map(|i| (i * 13 % 253) as u8).collect();
        let of = |bytes: &[u8]| {
            fingerprint_with(bytes.len() as u64, |off, buf| {
                let rest = &bytes[off as usize..];
                let n = rest.len().min(buf.len());
                buf[..n].copy_from_slice(&rest[..n]);
                Ok(n)
            })
            .unwrap()
        };
        assert_eq!(of(&small), "3e8-5ce399a9a0954e3a");
        assert_eq!(of(&large), "400000-708cd6285120b344");
        assert_eq!(of(&[]), "0-76be999e3e25b2a0");
    }

    /// A look at real pairs: `MS_PROBE_PAIRS="a.png=b.png;c.jpg=d.jpg" cargo test probe_pairs -- --ignored --nocapture`
    /// prints each pair's pHash and dHash distances, for choosing the sensitivity thresholds.
    #[test]
    #[ignore]
    fn probe_pairs() {
        let Ok(list) = std::env::var("MS_PROBE_PAIRS") else { return };
        for pair in list.split(';').filter(|p| !p.is_empty()) {
            let (a, b) = pair.split_once('=').expect("a=b");
            let (ha, hb) = (image_hash(Path::new(a), false).unwrap(), image_hash(Path::new(b), false).unwrap());
            let d = |x: &str, y: &str| (u64::from_str_radix(x, 16).unwrap() ^ u64::from_str_radix(y, 16).unwrap()).count_ones();
            let q: Vec<u32> = ha.quads.iter().zip(&hb.quads).map(|(x, y)| d(x, y)).collect();
            println!("PAIR {:28} phash {:2} dhash {:2} quads {:?}", Path::new(a).file_name().unwrap().to_string_lossy(), d(&ha.phash, &hb.phash), d(&ha.dhash, &hb.dhash), q);
        }
    }

    /// Distances between every two of the files in `MS_PROBE_FILES` (`;`-separated): what unrelated pictures score.
    #[test]
    #[ignore]
    fn probe_distinct() {
        let Ok(list) = std::env::var("MS_PROBE_FILES") else { return };
        let files: Vec<&str> = list.split(';').filter(|p| !p.is_empty()).collect();
        let hashes: Vec<ImageHash> = files.iter().map(|f| image_hash(Path::new(f), false).unwrap()).collect();
        let d = |x: &str, y: &str| (u64::from_str_radix(x, 16).unwrap() ^ u64::from_str_radix(y, 16).unwrap()).count_ones();
        for i in 0..files.len() {
            for j in i + 1..files.len() {
                let q: Vec<u32> = hashes[i].quads.iter().zip(&hashes[j].quads).map(|(x, y)| d(x, y)).collect();
                println!("DISTINCT phash {:2} dhash {:2} quads {:?}", d(&hashes[i].phash, &hashes[j].phash), d(&hashes[i].dhash, &hashes[j].dhash), q);
            }
        }
    }
}
