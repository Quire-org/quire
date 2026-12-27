//! When a picture was taken and by which camera, from its EXIF: what tells a burst (shots seconds
//! apart from one camera, or the ones an iPhone marked as one burst). Read from the file's header
//! only, so it works on pictures the app can't decode (HEIC) and costs little.

use serde::Serialize;
use crate::dupes::ReadAt;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Capture {
    /// When it was taken, in milliseconds, the camera's clock read as if it were UTC: only compared
    /// with other pictures from the same camera, so its time zone doesn't matter.
    pub at: f64,
    /// Whether `at` has the fraction of a second (else it is whole seconds).
    pub subsec: bool,
    /// The camera: its make and model, and when the file has its serial number, a short fingerprint of
    /// it (two bodies of one model told apart, the number itself kept nowhere).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub camera: Option<String>,
    /// The burst the camera says it belongs to (an iPhone's burst id).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub burst: Option<String>,
}

/// How much of a TIFF-based file (most RAW: ARW, DNG, NEF) is read first. The EXIF reader reads such
/// a file whole, 25 to 60 MB, though its EXIF sits near the start: the rest is read only when this
/// part doesn't hold it.
const TIFF_HEAD: u64 = 1 << 20;

/// The capture of a picture, read through `read_at` (a file on the drive, or one in the vault
/// decrypted as it is read): only the parts of it holding its EXIF.
pub fn capture_with((size, read_at): (u64, ReadAt<'_>)) -> Option<Capture> {
    capture_with_head(size, read_at, TIFF_HEAD)
}

fn capture_with_head(size: u64, read_at: ReadAt<'_>, head: u64) -> Option<Capture> {
    let mut r = BufReader::with_capacity(64 * 1024, At { read_at, size, pos: 0 });
    // Looked at in the buffer, not read: what is read next starts from the beginning again.
    let magic = r.fill_buf().ok()?.get(..4)?.to_vec();
    if magic == b"II*\0" || magic == b"MM\0*" {
        let mut bytes = vec![0; size.min(head) as usize];
        r.read_exact(&mut bytes).ok()?;
        match exif::Reader::new().continue_on_error(true).read_raw(bytes) {
            // All of it was in the part read: what it says is all there is.
            Ok(exif) => return capture_in(&exif),
            // Cut short: what was there may do, else the whole file is read.
            Err(e) => {
                if let Some(c) = e.distill_partial_result(|_| {}).ok().and_then(|exif| capture_in(&exif)) {
                    return Some(c);
                }
            }
        }
        if size <= head {
            return None;
        }
        r.seek(SeekFrom::Start(0)).ok()?;
    }
    let exif = exif::Reader::new().read_from_container(&mut r).ok()?;
    capture_in(&exif)
}

/// A file read through `read_at`, as the EXIF reader takes one (it reads and seeks).
struct At<'a> {
    read_at: ReadAt<'a>,
    size: u64,
    pos: u64,
}

impl Read for At<'_> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.pos >= self.size || buf.is_empty() {
            return Ok(0);
        }
        let n = (self.read_at)(self.pos, buf).map_err(std::io::Error::other)?;
        self.pos += n as u64;
        Ok(n)
    }
}

impl Seek for At<'_> {
    fn seek(&mut self, to: SeekFrom) -> std::io::Result<u64> {
        let at = match to {
            SeekFrom::Start(n) => n as i128,
            SeekFrom::Current(d) => self.pos as i128 + d as i128,
            SeekFrom::End(d) => self.size as i128 + d as i128,
        };
        if at < 0 {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "seek before the start"));
        }
        self.pos = at as u64;
        Ok(self.pos)
    }
}

fn capture_in(exif: &exif::Exif) -> Option<Capture> {
    use exif::{In, Tag, Value};
    let ascii = |tag: Tag| match exif.get_field(tag, In::PRIMARY).map(|f| &f.value) {
        Some(Value::Ascii(parts)) => parts.first().map(|p| String::from_utf8_lossy(p).trim().trim_matches('\0').to_string()).filter(|s| !s.is_empty()),
        _ => None,
    };
    // When it was taken, else when it was digitised (a scan). Never DateTime: that is when the file was
    // last saved, and a batch of edited files would read as shots seconds apart.
    let (taken, sub) = match ascii(Tag::DateTimeOriginal) {
        Some(t) => (t, ascii(Tag::SubSecTimeOriginal)),
        None => (ascii(Tag::DateTimeDigitized)?, ascii(Tag::SubSecTimeDigitized)),
    };
    let mut at = wall_ms(&taken)?;
    let fraction = sub.as_deref().map(|s| s.trim()).filter(|s| !s.is_empty() && s.len() <= 9 && s.bytes().all(|b| b.is_ascii_digit()));
    if let Some(f) = fraction {
        at += f.parse::<f64>().ok()? / 10f64.powi(f.len() as i32) * 1000.0;
    }
    let body = ascii(Tag::BodySerialNumber).map(|n| {
        use sha2::Digest;
        format!("#{}", hex::encode(&sha2::Sha256::digest(n.as_bytes())[..4]))
    });
    let camera = [ascii(Tag::Make), ascii(Tag::Model), body].into_iter().flatten().collect::<Vec<_>>().join(" ");
    let burst = match exif.get_field(Tag::MakerNote, In::PRIMARY).map(|f| &f.value) {
        Some(Value::Undefined(note, _)) => apple_burst(note),
        _ => None,
    };
    Some(Capture { at, subsec: fraction.is_some(), camera: (!camera.is_empty()).then_some(camera), burst })
}

/// "2026:12:12 19:53:31" (EXIF's form) as milliseconds since 1970, read as UTC.
fn wall_ms(text: &str) -> Option<f64> {
    let t = text.trim();
    let num = |a: usize, b: usize| t.get(a..b).and_then(|s| s.parse::<i64>().ok());
    if t.len() < 19 {
        return None;
    }
    let (y, mo, d, h, mi, s) = (num(0, 4)?, num(5, 7)?, num(8, 10)?, num(11, 13)?, num(14, 16)?, num(17, 19)?);
    // A camera with its clock never set writes zeros: no time to go by.
    if y < 1900 || !(1..=12).contains(&mo) || !(1..=31).contains(&d) || h > 23 || mi > 59 || s > 60 {
        return None;
    }
    // Days from 1970-01-01 to the date (Howard Hinnant's days_from_civil).
    let y2 = if mo <= 2 { y - 1 } else { y };
    let era = y2.div_euclid(400);
    let yoe = y2 - era * 400;
    let doy = (153 * (if mo > 2 { mo - 3 } else { mo + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(((days * 86_400 + h * 3600 + mi * 60 + s) * 1000) as f64)
}

/// The burst id an iPhone writes in its maker note (Apple's tag 0x000B), when this is Apple's.
fn apple_burst(note: &[u8]) -> Option<String> {
    // "Apple iOS\0", a version (2 bytes), "MM", then a big-endian IFD whose offsets count from the
    // start of the note.
    if note.len() < 16 || !note.starts_with(b"Apple iOS\0") || &note[12..14] != b"MM" {
        return None;
    }
    let u16_at = |o: usize| note.get(o..o + 2).map(|b| u16::from_be_bytes([b[0], b[1]]));
    let u32_at = |o: usize| note.get(o..o + 4).map(|b| u32::from_be_bytes([b[0], b[1], b[2], b[3]]));
    let count = u16_at(14)? as usize;
    for i in 0..count.min(256) {
        let e = 16 + i * 12;
        let (tag, kind, n) = (u16_at(e)?, u16_at(e + 2)?, u32_at(e + 4)? as usize);
        if tag != 0x000B || kind != 2 || n == 0 || n > 128 {
            continue;
        }
        let start = if n <= 4 { e + 8 } else { u32_at(e + 8)? as usize };
        let text = String::from_utf8_lossy(note.get(start..start + n)?).trim_matches('\0').trim().to_string();
        return (!text.is_empty()).then_some(text);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exif_times_read_as_milliseconds() {
        assert_eq!(wall_ms("1970:01:01 00:00:00"), Some(0.0));
        assert_eq!(wall_ms("1970:01:02 00:00:01"), Some(86_401_000.0));
        // One second apart reads one second apart, over a day's and a leap year's turn too.
        assert_eq!(wall_ms("2024:03:01 00:00:00").unwrap() - wall_ms("2024:02:29 23:59:59").unwrap(), 1000.0);
        assert_eq!(wall_ms("2026:12:12 19:53:32").unwrap() - wall_ms("2026:12:12 19:53:31").unwrap(), 1000.0);
        // A clock never set, or no time at all.
        assert_eq!(wall_ms("0000:00:00 00:00:00"), None);
        assert_eq!(wall_ms("    :  :     :  :  "), None);
        assert_eq!(wall_ms("2026:12:12"), None);
    }

    /// The capture of a picture whose bytes are at hand.
    fn capture_of_bytes(bytes: &[u8]) -> Option<Capture> {
        read_counting(bytes.to_vec(), TIFF_HEAD).0
    }

    /// A maker note as an iPhone writes one: the header, then entries, the burst id's text after them.
    fn apple_note(entries: &[(u16, u16, &[u8])]) -> Vec<u8> {
        let mut note = b"Apple iOS\0\0\x01MM".to_vec();
        note.extend_from_slice(&(entries.len() as u16).to_be_bytes());
        let mut data_at = 16 + entries.len() * 12 + 4;
        let mut data = vec![];
        for (tag, kind, value) in entries {
            note.extend_from_slice(&tag.to_be_bytes());
            note.extend_from_slice(&kind.to_be_bytes());
            note.extend_from_slice(&(value.len() as u32).to_be_bytes());
            if value.len() <= 4 {
                let mut v = value.to_vec();
                v.resize(4, 0);
                note.extend_from_slice(&v);
            } else {
                note.extend_from_slice(&(data_at as u32).to_be_bytes());
                data.extend_from_slice(value);
                data_at += value.len();
            }
        }
        note.extend_from_slice(&[0; 4]);
        note.extend_from_slice(&data);
        note
    }

    #[test]
    fn an_iphones_burst_id_is_read_from_its_maker_note() {
        let id = b"5D4E1F0A-9B8C-4D3E-A2F1-0123456789AB\0";
        let note = apple_note(&[(0x0001, 9, &[0, 0, 0, 14]), (0x000B, 2, id)]);
        assert_eq!(apple_burst(&note).as_deref(), Some("5D4E1F0A-9B8C-4D3E-A2F1-0123456789AB"));
        // No burst id, another maker's note, or a note cut short: none, and nothing read past its end.
        assert_eq!(apple_burst(&apple_note(&[(0x0001, 9, &[0, 0, 0, 14])])), None);
        assert_eq!(apple_burst(b"SONY DSC \0\0\0 and the rest of it"), None);
        assert_eq!(apple_burst(&note[..note.len() - 10]), None);
    }

    /// A JPEG holding only an EXIF block with these fields.
    fn jpeg_with(fields: &[exif::Field]) -> Vec<u8> {
        let mut w = exif::experimental::Writer::new();
        for f in fields {
            w.push_field(f);
        }
        let mut tiff = std::io::Cursor::new(vec![]);
        w.write(&mut tiff, false).unwrap();
        let tiff = tiff.into_inner();
        let mut jpeg = vec![0xFF, 0xD8, 0xFF, 0xE1];
        jpeg.extend_from_slice(&((tiff.len() + 8) as u16).to_be_bytes());
        jpeg.extend_from_slice(b"Exif\0\0");
        jpeg.extend_from_slice(&tiff);
        jpeg.extend_from_slice(&[0xFF, 0xD9]);
        jpeg
    }

    fn ascii(tag: exif::Tag, text: &str) -> exif::Field {
        exif::Field { tag, ifd_num: exif::In::PRIMARY, value: exif::Value::Ascii(vec![text.as_bytes().to_vec()]) }
    }

    #[test]
    fn a_pictures_time_fraction_and_camera_are_read() {
        use exif::Tag;
        let a = capture_of_bytes(&jpeg_with(&[ascii(Tag::Make, "SONY"), ascii(Tag::Model, "ILCE-7M3"), ascii(Tag::DateTimeOriginal, "2026:12:12 19:53:31"), ascii(Tag::SubSecTimeOriginal, "25")])).unwrap();
        assert_eq!(a.camera.as_deref(), Some("SONY ILCE-7M3"));
        assert!(a.subsec);
        assert_eq!(a.at, wall_ms("2026:12:12 19:53:31").unwrap() + 250.0);
        assert_eq!(a.burst, None);
        // Two bodies of one model told apart, by a fingerprint of the serial number, not the number.
        let serial = |n: &str| capture_of_bytes(&jpeg_with(&[ascii(Tag::Make, "SONY"), ascii(Tag::Model, "ILCE-7M3"), ascii(Tag::BodySerialNumber, n), ascii(Tag::DateTimeOriginal, "2026:12:12 19:53:31")])).unwrap().camera.unwrap();
        assert_ne!(serial("4711001"), serial("4711002"));
        assert_eq!(serial("4711001"), serial("4711001"));
        assert!(serial("4711001").starts_with("SONY ILCE-7M3 #") && !serial("4711001").contains("4711001"));
        // Whole seconds only, as a Lightroom export has it.
        let b = capture_of_bytes(&jpeg_with(&[ascii(Tag::DateTimeOriginal, "2026:12:12 19:53:32")])).unwrap();
        assert!(!b.subsec);
        assert_eq!(b.camera, None);
        assert_eq!(b.at - a.at, 750.0);
    }

    #[test]
    fn a_picture_without_exif_has_no_capture() {
        assert_eq!(capture_of_bytes(b"not a picture"), None);
    }

    #[test]
    fn the_time_a_file_was_saved_is_not_taken_for_when_it_was_taken() {
        use exif::Tag;
        // An edited file with only DateTime (when it was saved): no time to go by.
        assert_eq!(capture_of_bytes(&jpeg_with(&[ascii(Tag::Make, "SONY"), ascii(Tag::DateTime, "2026:12:12 19:53:31")])), None);
        // A scan's time of digitising does, with its fraction.
        let scan = capture_of_bytes(&jpeg_with(&[ascii(Tag::DateTimeDigitized, "2026:12:12 19:53:31"), ascii(Tag::SubSecTimeDigitized, "5")])).unwrap();
        assert_eq!(scan.at, wall_ms("2026:12:12 19:53:31").unwrap() + 500.0);
    }

    /// A TIFF-based file (as most RAW are) with these fields, then `pad` bytes of picture after them.
    fn tiff_with(fields: &[exif::Field], pad: usize) -> Vec<u8> {
        let mut w = exif::experimental::Writer::new();
        for f in fields {
            w.push_field(f);
        }
        let mut tiff = std::io::Cursor::new(vec![]);
        w.write(&mut tiff, false).unwrap();
        let mut bytes = tiff.into_inner();
        bytes.resize(bytes.len() + pad, 0);
        bytes
    }

    /// The capture of `bytes`, and how many of them were read for it.
    fn read_counting(bytes: Vec<u8>, head: u64) -> (Option<Capture>, usize) {
        let read = std::rc::Rc::new(std::cell::Cell::new(0));
        let counted = read.clone();
        let size = bytes.len() as u64;
        let read_at: ReadAt = Box::new(move |off, buf: &mut [u8]| {
            let from = (off as usize).min(bytes.len());
            let n = buf.len().min(bytes.len() - from);
            buf[..n].copy_from_slice(&bytes[from..from + n]);
            counted.set(counted.get() + n);
            Ok(n)
        });
        (capture_with_head(size, read_at, head), read.get())
    }

    #[test]
    fn a_raw_file_is_read_only_as_far_as_its_exif() {
        use exif::Tag;
        let fields = [ascii(Tag::Make, "SONY"), ascii(Tag::Model, "ILCE-7M3"), ascii(Tag::DateTimeOriginal, "2026:12:12 19:53:31")];
        // 8 MB of picture after the EXIF: the first megabyte is read, not the rest.
        let (c, read) = read_counting(tiff_with(&fields, 8 << 20), TIFF_HEAD);
        assert_eq!(c.unwrap().camera.as_deref(), Some("SONY ILCE-7M3"));
        assert!(read <= (TIFF_HEAD + 64 * 1024) as usize, "read {read} bytes");
        // EXIF reaching past the part read first: the whole file is read, and the time still found.
        let (c, _) = read_counting(tiff_with(&fields, 1000), 16);
        assert_eq!(c.unwrap().at, wall_ms("2026:12:12 19:53:31").unwrap());
        // A TIFF read whole that says no time: none, and nothing read twice.
        let small = tiff_with(&[ascii(Tag::Make, "SONY")], 0);
        let len = small.len();
        let (c, read) = read_counting(small, TIFF_HEAD);
        assert_eq!(c, None);
        assert!(read <= len, "read {read} of {len} bytes");
    }
}
