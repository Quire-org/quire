//! Animations from Find: a zip of pictures, each with a time of its own. Read frame by frame, to play
//! in Find as they are, or made into a GIF as they come in.

use crate::media;
use image::RgbImage;
use std::io::{Cursor, Read, Write};
use std::path::Path;

/// The most one frame may unpack to, and all of them when they are held at once (played in Find).
const MAX_FRAME: u64 = 64 * 1024 * 1024;
const MAX_HELD: usize = 256 * 1024 * 1024;
/// The most pixels one frame may have, and those drawn at once may have together: a small file can
/// unpack to a picture that fills the memory.
const MAX_PIXELS: u64 = 40_000_000;
const MAX_DRAWN: u64 = 160_000_000;

/// The frames of an animation, in its zip.
pub struct Frames {
    zip: zip::ZipArchive<Cursor<Vec<u8>>>,
    /// Each frame's name in the zip, in the order they play.
    names: Vec<String>,
}

impl Frames {
    /// A frame not there by its name is taken by its place among the zip's pictures (a platform that
    /// keeps the frames but not their names gives them by number).
    pub fn open(zip: Vec<u8>, files: &[String]) -> Result<Frames, String> {
        let zip = zip::ZipArchive::new(Cursor::new(zip)).map_err(|e| format!("the frames didn't unpack: {e}"))?;
        let mut pictures: Vec<String> = zip.file_names().filter_map(|n| n.ok()).filter(|n| !n.ends_with('/') && media::classify(Path::new(n.as_ref())) == Some(media::MediaKind::Image)).map(|n| n.into_owned()).collect();
        pictures.sort();
        let names = files
            .iter()
            .enumerate()
            .map(|(i, f)| if zip.index_for_name(f).is_some() { Ok(f.clone()) } else { pictures.get(i).cloned().ok_or_else(|| format!("frame {f} is missing from the zip")) })
            .collect::<Result<Vec<_>, _>>()?;
        if names.is_empty() {
            return Err("the animation has no frames".into());
        }
        Ok(Frames { zip, names })
    }

    /// One frame's picture, as it is in the zip. One that unpacks to more than a picture can be is refused.
    fn read(&mut self, i: usize) -> Result<Vec<u8>, String> {
        let name = &self.names[i];
        let entry = self.zip.by_name(name).map_err(|_| format!("frame {name} is missing from the zip"))?;
        let mut out = Vec::new();
        entry.take(MAX_FRAME + 1).read_to_end(&mut out).map_err(|e| e.to_string())?;
        if out.len() as u64 > MAX_FRAME {
            return Err("the animation's frames are larger than an animation's can be".into());
        }
        Ok(out)
    }

    /// Every frame, for the page to play: how many, each one's length (32-bit, little-endian), then each.
    pub fn packed(&mut self) -> Result<Vec<u8>, String> {
        let mut head = (self.names.len() as u32).to_le_bytes().to_vec();
        let mut body = Vec::new();
        for i in 0..self.names.len() {
            let frame = self.read(i)?;
            head.extend((frame.len() as u32).to_le_bytes());
            body.extend(frame);
            if body.len() > MAX_HELD {
                return Err("the animation is too large to play here".into());
            }
        }
        head.extend(body);
        Ok(head)
    }

    /// The animation as a GIF that plays over and over, each frame for its own time (`delays`, in
    /// milliseconds). One palette for all of it, made from frames spread over it, so what doesn't move
    /// doesn't flicker; each frame holds only what changed. `go_on` is asked between frames: false stops it.
    pub fn write_gif(&mut self, delays: &[u32], out: impl Write, go_on: impl Fn() -> bool) -> Result<(), String> {
        let first = decode(&self.read(0)?, None)?;
        let size = first.dimensions();
        let (w, h) = (u16::try_from(size.0), u16::try_from(size.1));
        let (Ok(w), Ok(h)) = (w, h) else { return Err("the animation is too large for a GIF".into()) };
        let colours = self.colours(size, &go_on)?;
        let mut gif = gif::Encoder::new(out, w, h, &colours.palette).map_err(|e| e.to_string())?;
        gif.set_repeat(gif::Repeat::Infinite).map_err(|e| e.to_string())?;

        let times = centiseconds(delays, self.names.len());
        let threads = std::thread::available_parallelism().map_or(2, |n| n.get()).min(8).min((MAX_DRAWN / (u64::from(size.0) * u64::from(size.1)).max(1)) as usize).max(1);
        // A frame waits for the next, whose time joins its own when nothing changed.
        let mut waiting: Option<gif::Frame<'static>> = None;
        let mut before: Vec<u8> = Vec::new();
        for start in (0..self.names.len()).step_by(threads) {
            if !go_on() {
                return Err("stopped".into());
            }
            let batch = (start..(start + threads).min(self.names.len())).map(|i| self.read(i)).collect::<Result<Vec<_>, _>>()?;
            let drawn: Vec<Result<Vec<u8>, String>> = std::thread::scope(|s| {
                let work: Vec<_> = batch.iter().map(|b| s.spawn(|| decode(b, Some(size)).map(|p| colours.draw(&p)))).collect();
                work.into_iter().map(|t| t.join().unwrap_or_else(|_| Err("a frame couldn't be drawn".into()))).collect()
            });
            for (i, now) in (start..).zip(drawn) {
                let now = now?;
                match (changed(&before, &now, w as usize), &mut waiting) {
                    (None, Some(f)) => f.delay = f.delay.saturating_add(times[i]),
                    (area, last) => {
                        if let Some(f) = last.take() {
                            gif.write_frame(&f).map_err(|e| e.to_string())?;
                        }
                        *last = Some(frame(&before, &now, w as usize, area.unwrap_or((0, 0, w as usize, h as usize)), times[i]));
                    }
                }
                before = now;
            }
        }
        if let Some(f) = waiting {
            gif.write_frame(&f).map_err(|e| e.to_string())?;
        }
        gif.into_inner().map(|_| ()).map_err(|e| e.to_string())
    }

    /// The colours that show the whole animation best, from pixels of up to 24 frames spread over it.
    fn colours(&mut self, size: (u32, u32), go_on: &impl Fn() -> bool) -> Result<Colours, String> {
        const FRAMES: usize = 24;
        const PIXELS: usize = 400_000;
        let step = self.names.len().div_ceil(FRAMES);
        let picked: Vec<usize> = (0..self.names.len()).step_by(step).collect();
        let every = (size.0 as usize * size.1 as usize * picked.len()).div_ceil(PIXELS).max(1);
        let mut seen = Vec::new();
        for i in picked {
            if !go_on() {
                return Err("stopped".into());
            }
            let picture = decode(&self.read(i)?, Some(size))?;
            seen.extend(picture.pixels().step_by(every).flat_map(|p| [p[0], p[1], p[2], 255]));
        }
        Ok(Colours::of(&seen))
    }
}

fn decode(bytes: &[u8], size: Option<(u32, u32)>) -> Result<RgbImage, String> {
    let reader = || image::ImageReader::new(Cursor::new(bytes)).with_guessed_format().map_err(|e| e.to_string());
    let bad = |e: image::ImageError| format!("a frame isn't a picture: {e}");
    let (w, h) = reader()?.into_dimensions().map_err(bad)?;
    if u64::from(w) * u64::from(h) > MAX_PIXELS {
        return Err("the animation's frames are larger than an animation's can be".into());
    }
    let picture = reader()?.decode().map_err(bad)?.to_rgb8();
    Ok(match size {
        Some((w, h)) if picture.dimensions() != (w, h) => image::imageops::thumbnail(&picture, w, h),
        _ => picture,
    })
}

/// Each frame's time in hundredths of a second, as a GIF keeps it: rounded so that they add up, and
/// none under two (players take less for "as fast as you like", which they play slowly).
fn centiseconds(delays: &[u32], frames: usize) -> Vec<u16> {
    let (mut at, mut told) = (0u64, 0u64);
    (0..frames)
        .map(|i| {
            at += u64::from(delays.get(i).copied().unwrap_or(100));
            let cs = ((at + 5) / 10).saturating_sub(told).clamp(2, u64::from(u16::MAX));
            told += cs;
            cs as u16
        })
        .collect()
}

/// The pixel that shows the frame before through: the last of the 256, no colour of its own.
const THROUGH: u8 = 255;

struct Colours {
    palette: Vec<u8>,
    /// The nearest of the palette to each colour, by the top six bits of its parts.
    nearest: Vec<u8>,
}

impl Colours {
    fn of(rgba: &[u8]) -> Colours {
        let found = color_quant::NeuQuant::new(3, THROUGH as usize, rgba);
        let mut nearest = Vec::with_capacity(1 << 18);
        for i in 0..1u32 << 18 {
            let part = |shift: u32| (((i >> shift) & 63) as u8) << 2 | 2;
            nearest.push(found.index_of(&[part(12), part(6), part(0), 255]) as u8);
        }
        Colours { palette: found.color_map_rgb(), nearest }
    }

    /// A picture in these colours, what each pixel is off by passed on to those beside and below it
    /// (Floyd–Steinberg), so shades between two of them don't show as bands.
    fn draw(&self, picture: &RgbImage) -> Vec<u8> {
        let w = picture.width() as usize;
        let mut out = Vec::with_capacity(w * picture.height() as usize);
        // One pixel more at each end, so the edges pass theirs on to nothing.
        let mut here = vec![[0i32; 3]; w + 2];
        let mut below = vec![[0i32; 3]; w + 2];
        for row in picture.rows() {
            for (x, p) in row.enumerate() {
                let want: [i32; 3] = std::array::from_fn(|c| (i32::from(p[c]) + here[x + 1][c] / 16).clamp(0, 255));
                let i = self.nearest[((want[0] >> 2) << 12 | (want[1] >> 2) << 6 | want[2] >> 2) as usize];
                for c in 0..3 {
                    let off = want[c] - i32::from(self.palette[i as usize * 3 + c]);
                    here[x + 2][c] += off * 7;
                    below[x][c] += off * 3;
                    below[x + 1][c] += off * 5;
                    below[x + 2][c] += off;
                }
                out.push(i);
            }
            std::mem::swap(&mut here, &mut below);
            below.fill([0; 3]);
        }
        out
    }
}

/// The part of a frame that differs from the one before (left, top, right, bottom), if any does.
fn changed(before: &[u8], now: &[u8], w: usize) -> Option<(usize, usize, usize, usize)> {
    if before.len() != now.len() {
        return Some((0, 0, w, now.len() / w));
    }
    let mut area: Option<(usize, usize, usize, usize)> = None;
    for (y, (a, b)) in before.chunks(w).zip(now.chunks(w)).enumerate() {
        let Some(l) = a.iter().zip(b).position(|(p, q)| p != q) else { continue };
        let r = a.iter().zip(b).rposition(|(p, q)| p != q).unwrap_or(l) + 1;
        area = Some(area.map_or((l, y, r, y + 1), |(al, t, ar, _)| (al.min(l), t, ar.max(r), y + 1)));
    }
    area
}

/// A frame of only what changed: that part of it, the pixels in it that didn't left through.
fn frame(before: &[u8], now: &[u8], w: usize, (l, t, r, b): (usize, usize, usize, usize), delay: u16) -> gif::Frame<'static> {
    let mut buffer = Vec::with_capacity((r - l) * (b - t));
    for y in t..b {
        let row = y * w + l..y * w + r;
        match before.get(row.clone()) {
            Some(was) => buffer.extend(now[row].iter().zip(was).map(|(p, q)| if p == q { THROUGH } else { *p })),
            None => buffer.extend_from_slice(&now[row]),
        }
    }
    gif::Frame { delay, dispose: gif::DisposalMethod::Keep, transparent: Some(THROUGH), left: l as u16, top: t as u16, width: (r - l) as u16, height: (b - t) as u16, buffer: buffer.into(), ..Default::default() }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{AnimationDecoder, Rgb};

    /// A zip of 40 × 30 frames, a light square moving over a dark slope; the third the same as the second.
    fn zipped(names: &[&str]) -> Vec<u8> {
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for (n, name) in names.iter().enumerate() {
            let at = [0u32, 10, 10, 20][n];
            let picture = RgbImage::from_fn(40, 30, |x, y| if x >= at && x < at + 8 && y < 8 { Rgb([250, 240, 90]) } else { Rgb([10, 20 + x as u8, 60]) });
            let mut png = Cursor::new(Vec::new());
            picture.write_to(&mut png, image::ImageFormat::Png).unwrap();
            zip.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
            zip.write_all(png.get_ref()).unwrap();
        }
        zip.finish().unwrap().into_inner()
    }
    const NAMES: [&str; 4] = ["000.png", "001.png", "002.png", "003.png"];

    #[test]
    fn a_gif_keeps_each_frame_and_its_time_and_joins_the_ones_alike() {
        let files: Vec<String> = NAMES.map(String::from).to_vec();
        let mut frames = Frames::open(zipped(&NAMES), &files).unwrap();
        let mut out = Vec::new();
        frames.write_gif(&[80, 100, 60, 1200], &mut out, || true).unwrap();
        let back = image::codecs::gif::GifDecoder::new(Cursor::new(&out)).unwrap().into_frames().collect_frames().unwrap();
        let ms: Vec<u32> = back.iter().map(|f| f.delay().numer_denom_ms().0).collect();
        assert_eq!(ms, [80, 160, 1200]);
        // Drawn over the frame before, each is the whole picture: the square where it is, and not where it was.
        for (f, at) in back.iter().zip([0u32, 10, 20]) {
            assert_eq!(f.buffer().dimensions(), (40, 30));
            let near = |x: u32, y: u32, want: [u8; 3]| f.buffer().get_pixel(x, y).0.iter().zip(want).all(|(a, b)| a.abs_diff(b) < 40);
            assert!(near(at + 4, 4, [250, 240, 90]), "the square at {at}");
            assert!(near(35, 4, [10, 55, 60]) && (at == 0 || near(4, 4, [10, 24, 60])), "behind it at {at}");
        }
        assert!(out.windows(11).any(|w| w == b"NETSCAPE2.0"), "plays over and over");
        // Stopped between frames, it says so.
        assert_eq!(frames.write_gif(&[80; 4], Vec::new(), || false).unwrap_err(), "stopped");
    }

    #[test]
    fn frames_are_found_by_name_or_by_place_and_packed_in_order() {
        let png = |f: &mut Frames, i| f.read(i).unwrap();
        let mut named = Frames::open(zipped(&NAMES), &["003.png".into(), "000.png".into()]).unwrap();
        let mut placed = Frames::open(zipped(&NAMES), &["0.jpg".into(), "1.jpg".into()]).unwrap();
        let mut all = Frames::open(zipped(&NAMES), &NAMES.map(String::from)).unwrap();
        assert_eq!(png(&mut named, 0), png(&mut all, 3));
        assert_eq!(png(&mut placed, 1), png(&mut all, 1));
        let packed = named.packed().unwrap();
        let len = |at: usize| u32::from_le_bytes(packed[at..at + 4].try_into().unwrap()) as usize;
        assert_eq!((len(0), len(4), packed.len()), (2, png(&mut all, 3).len(), 12 + len(4) + len(8)));
        assert_eq!(packed[12..12 + len(4)], png(&mut all, 3));
        assert!(Frames::open(zipped(&NAMES), &vec!["x.jpg".to_string(); 5]).is_err());
        assert!(Frames::open(zipped(&NAMES), &[]).is_err());
    }

    #[test]
    fn a_frame_that_unpacks_to_too_many_pixels_is_refused_unread() {
        // A picture said to be 20,000 pixels each way, with none of them there.
        let mut bmp = b"BM".to_vec();
        bmp.extend([54u32, 0, 54, 40, 20_000, 20_000].iter().flat_map(|n| n.to_le_bytes()));
        bmp.extend([1u16, 24].iter().flat_map(|n| n.to_le_bytes()));
        bmp.extend([0u8; 24]);
        assert!(decode(&bmp, None).unwrap_err().contains("larger"));
    }

    #[test]
    fn times_add_up_and_none_is_too_short_to_be_kept() {
        assert_eq!(centiseconds(&[33, 33, 34, 0], 5), [3, 4, 3, 2, 8]);
    }
}
