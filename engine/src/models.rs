//! The models Quire offers, and the files each is made of.
//!
//! Nothing is downloaded unless the user asks for it in Quire
//! (`--download`), and work is refused while something it needs is missing,
//! so a picture never starts a download of its own.
//!
//! The files are listed where Koharu's crates look for them in the store, at
//! the revisions of the Koharu `rev` in Cargo.toml. When raising `rev`, check
//! them against Koharu's `model_repository!` lists, its font set and its local
//! catalog (koharu-translator/src/local/catalog.rs): a file Koharu asks for that
//! is missing here would still be downloaded the first time a page needs it.

use std::{
    collections::HashMap,
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use anyhow::{Context as _, Result, bail};
use koharu_runtime::{HuggingFaceFile, Store};
use serde::Serialize;

/// The language model used when the user has not chosen one.
pub const DEFAULT_TRANSLATOR: &str = "qwen3.5-4b";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    /// The text tools' shared parts: finding the text, painting it out, lettering, and the GPU runtimes.
    Base,
    /// Reads the text (OCR); which one depends on the language of the page.
    Reader,
    /// A language model, which translates text the text tools found.
    Translator,
    /// A plugin's own model, as its manifest declares it (`ownModels`): its files and where they come from.
    Plugin,
    /// Puts pictures and words in one space, for the app's tag suggestions and search by text. ONNX, CPU.
    Embedder,
    /// Names what is in anime and manga pictures, as tags (characters included). ONNX, CPU.
    Tagger,
    /// Finds the subjects of a picture, for Scrapbook's stickers. ONNX, CPU.
    Cutout,
    /// Finds faces and tells whose they are, for People: real people in photos, characters in drawings. ONNX, CPU.
    Faces,
}

struct File {
    repository: &'static str,
    revision: &'static str,
    name: &'static str,
    dataset: bool,
    size: u64,
    /// The model it is part of, for a file not published for download (no `repository`) that is looked
    /// for locally instead.
    owner: &'static str,
}

impl File {
    const fn model(repository: &'static str, revision: &'static str, name: &'static str, size: u64) -> Self {
        Self { repository, revision, name, dataset: false, size, owner: "" }
    }

    fn hf(&self) -> HuggingFaceFile<'static> {
        if self.dataset {
            HuggingFaceFile::pinned_dataset(self.repository, self.revision, self.name)
        } else {
            HuggingFaceFile::pinned(self.repository, self.revision, self.name)
        }
    }

    fn exists(&self) -> bool {
        match self.local() {
            Some(path) => path.is_file(),
            None => self.hf().exists(),
        }
    }

    /// A file not published for download (a plugin's model before it is uploaded): in the folder
    /// `QUIRE_MODEL_<ID>` names (`MY_MODEL` for `my-model`), else in the store's `local/<id>/`.
    fn local(&self) -> Option<PathBuf> {
        if !self.repository.is_empty() {
            return None;
        }
        let var = format!("QUIRE_MODEL_{}", self.owner.to_uppercase().replace(['-', '.'], "_"));
        Some(match std::env::var_os(&var) {
            Some(dir) => PathBuf::from(dir).join(self.name),
            None => local_dir(self.owner).join(self.name),
        })
    }

    /// Where Koharu keeps it (`koharu-runtime`'s `HuggingFaceFile::path`, which is private).
    fn path(&self) -> PathBuf {
        if let Some(path) = self.local() {
            return path;
        }
        Store::root()
            .join("hugging-face")
            .join(if self.dataset { "datasets" } else { "models" })
            .join(self.repository.replace(['/', '\\'], "--"))
            .join("snapshots")
            .join(self.revision)
            .join(self.name)
    }
}

pub struct Model {
    pub id: &'static str,
    pub kind: Kind,
    pub name: &'static str,
    pub note: &'static str,
    files: &'static [File],
    /// It runs on the GPU runtimes itself (a plugin's model may say so).
    runtimes: bool,
}

/// Where a model's files not published for download are put by hand.
pub fn local_dir(id: &str) -> PathBuf {
    Store::root().join("local").join(id)
}

/// A plugin's own model as its manifest declares it (`ownModels` in plugin.json).
#[derive(serde::Deserialize, PartialEq)]
struct Declared {
    /// The plugin whose manifest it is, as the app names it.
    #[serde(default)]
    plugin: String,
    id: String,
    name: String,
    #[serde(default)]
    note: String,
    #[serde(default)]
    runtimes: bool,
    files: Vec<DeclaredFile>,
}

#[derive(serde::Deserialize, PartialEq)]
struct DeclaredFile {
    #[serde(default)]
    repository: String,
    #[serde(default)]
    revision: String,
    name: String,
    #[serde(default)]
    dataset: bool,
    #[serde(default)]
    size: u64,
}

/// Plugins' own models, declared while the engine runs: they live as long as it does. Each with the
/// declaration it was made from, to tell a plugin's update from the same declaration sent again.
static DECLARED: Mutex<Vec<(Declared, &'static Model)>> = Mutex::new(Vec::new());

/// Plugins' own models (a JSON list of `ownModels` entries), added to the catalogue. One that can't be
/// taken is left out, and said on stderr: the other models don't go with it.
pub fn declare(json: &str) -> Result<()> {
    let list: Vec<serde_json::Value> = serde_json::from_str(json).context("the plugins' models aren't a list")?;
    for m in list {
        let id = m["id"].as_str().unwrap_or("without an id").to_owned();
        if let Err(error) = serde_json::from_value(m).context("it couldn't be read").and_then(declare_one) {
            eprintln!("a plugin's model is left out ({id}): {error:#}");
        }
    }
    Ok(())
}

/// A plugin that declares one of its models again with something changed (it was updated) replaces it;
/// an id of the engine's own models or of another plugin's is refused, so no plugin can stand in for
/// another's. The files' paths in the store are made from their repository, revision and name, so
/// those must be a Hugging Face `owner/name` at a commit (or no repository: put in by hand) and a
/// relative name.
fn declare_one(m: Declared) -> Result<()> {
    let leak = |s: &str| -> &'static str { Box::leak(s.to_owned().into_boxed_str()) };
    let mut declared = DECLARED.lock().unwrap_or_else(|p| p.into_inner());
    // "all" is every model, where one is named to remove.
    if m.id == "all" || MODELS.iter().any(|b| b.id == m.id) {
        bail!("{} is one of the engine's own, not a plugin's", m.id);
    }
    if m.id.is_empty() || m.id.len() > 64 || m.id.starts_with('.') || !m.id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.') {
        bail!("a plugin's model id must be 1-64 of a-z, 0-9, - and . (not first)");
    }
    for f in &m.files {
        if !f.repository.is_empty() && !(repository_ok(&f.repository) && revision_ok(&f.revision)) {
            bail!("{} must come from a Hugging Face repository named owner/name, at a commit (40 hex digits)", f.name);
        }
        if !name_ok(&f.name) {
            bail!("a file's name must be a relative path (\"{}\")", f.name);
        }
    }
    let at = declared.iter().position(|(d, _)| d.id == m.id);
    match at {
        Some(i) if declared[i].0 == m => return Ok(()),
        Some(i) if declared[i].0.plugin != m.plugin => bail!("it is already another plugin's ({})", declared[i].0.plugin),
        _ => {}
    }
    let owner = leak(&m.id);
    let files: Vec<File> = m.files.iter().map(|f| File { repository: leak(&f.repository), revision: leak(&f.revision), name: leak(&f.name), dataset: f.dataset, size: f.size, owner }).collect();
    let model = Box::leak(Box::new(Model { id: owner, kind: Kind::Plugin, name: leak(&m.name), note: leak(&m.note), files: Box::leak(files.into_boxed_slice()), runtimes: m.runtimes }));
    match at {
        Some(i) => declared[i] = (m, model),
        None => declared.push((m, model)),
    }
    Ok(())
}

/// A Hugging Face repository's name, `owner/name`: the store makes one folder of it.
fn repository_ok(repository: &str) -> bool {
    let part = |p: &str| !p.is_empty() && p.len() <= 96 && !p.contains("..") && p.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
    repository.split_once('/').is_some_and(|(owner, name)| part(owner) && part(name))
}

/// A commit, the only revision whose files can't change under the same name.
fn revision_ok(revision: &str) -> bool {
    revision.len() == 40 && revision.bytes().all(|b| b.is_ascii_hexdigit())
}

/// A file's name in its repository: relative, with no `..`, `.` or root in it.
fn name_ok(name: &str) -> bool {
    !name.is_empty() && !name.contains('\\') && Path::new(name).components().all(|c| matches!(c, Component::Normal(_)))
}

/// Every model: the engine's own, then the plugins'.
fn all() -> Vec<&'static Model> {
    MODELS.iter().chain(DECLARED.lock().unwrap_or_else(|p| p.into_inner()).iter().map(|(_, m)| *m)).collect()
}

const LAYOUT: &str = "mayocream/koharu-layout-rfdetr-seg-2xl-1152";
const LAYOUT_REV: &str = "aed55fdb8ca953c6bec33cf6ed6dd52a9b72bfa2";
const LAMA: &str = "mayocream/lama-manga";
const LAMA_REV: &str = "f91c85b26913b3e83f9877867b4c336da3675238";
const MANGA_OCR: &str = "mayocream/manga-ocr";
const MANGA_OCR_REV: &str = "4380edba990b959c508752350955350c1c80c31c";
const HAYAI_OCR: &str = "JustANormalTinkerer/hayai-ocr-v2";
const HAYAI_OCR_REV: &str = "4a4ce477c9a8841f208b94e1d9ed5c0938965e05";
const QWEN_4B: &str = "unsloth/Qwen3.5-4B-GGUF";
const QWEN_4B_REV: &str = "e87f176479d0855a907a41277aca2f8ee7a09523";
const GEMMA_E4B: &str = "unsloth/gemma-4-E4B-it-qat-GGUF";
const GEMMA_E4B_REV: &str = "8c5a9e4fd5482e2be20fe0bf013b4c262a8f4265";
const GEMMA_12B: &str = "unsloth/gemma-4-12B-it-qat-GGUF";
const GEMMA_12B_REV: &str = "980b060c40a8539ac159e0501a3e0f66a6365af3";
const SIGLIP: &str = "onnx-community/siglip2-base-patch16-256-ONNX";
const SIGLIP_REV: &str = "d1114256522a37ffa257a0a58017348ab0058db2";
pub const SIGLIP_VISION: &str = "onnx/vision_model_fp16.onnx";
pub const SIGLIP_TEXT: &str = "onnx/text_model_fp16.onnx";
pub const SIGLIP_TOKENIZER: &str = "tokenizer.json";
const PIXAI: &str = "deepghs/pixai-tagger-v0.9-onnx";
const PIXAI_REV: &str = "d8cf666911a2c3d10d586d7823259192313c7eb7";
pub const PIXAI_MODEL: &str = "model.onnx";
pub const PIXAI_TAGS: &str = "selected_tags.csv";
const CUTOUT: &str = "onnx-community/BiRefNet_lite-ONNX";
const CUTOUT_REV: &str = "de15b22ba131738a16dff04aab8bdf8dc32e3ac1";
pub const CUTOUT_MODEL: &str = "onnx/model.onnx";
const AURAFACE: &str = "fal/AuraFace-v1";
const AURAFACE_REV: &str = "af6d057c9b0ec4071d4c49c80e3539258798b609";
pub const SCRFD_MODEL: &str = "scrfd_10g_bnkps.onnx";
pub const AURAFACE_MODEL: &str = "glintr100.onnx";
const ANIME_FACE: &str = "deepghs/anime_face_detection";
const ANIME_FACE_REV: &str = "784dc4c0bb692351ddcdbe6131a050b17d3025d5";
pub const ANIME_FACE_MODEL: &str = "face_detect_v1.4_s/model.onnx";
const CCIP: &str = "deepghs/ccip_onnx";
const CCIP_REV: &str = "eb2acdd29af1703388d3d0c04221add322bc9110";
// The larger CCIP: on deepghs' public character test sets it found 93% of a character's faces at 99%
// right, where caformer-24 found 76–80%.
pub const CCIP_MODEL: &str = "ccip-caformer_b36-24/model_feat.onnx";

pub static MODELS: &[Model] = &[
    Model {
        id: "base",
        kind: Kind::Base,
        runtimes: false,
        name: "Text finder and clean-up",
        note: "Finds text and balloons in pictures, paints the original text out and letters new text in. Needed with every text reader and language model.",
        files: &[
            File::model(LAYOUT, LAYOUT_REV, "inference_config.json", 551),
            File::model(LAYOUT, LAYOUT_REV, "model.safetensors", 161_292_684),
            File::model(LAMA, LAMA_REV, "lama-manga.safetensors", 204_332_996),
            File { repository: "mayocream/fonts", revision: "304901a868bebd5f31f95664a462e5839873d939", name: "index.json", dataset: true, size: 6_502_901, owner: "" },
        ],
    },
    Model {
        id: "manga-ocr",
        kind: Kind::Reader,
        runtimes: false,
        name: "Japanese",
        note: "Manga OCR, made for Japanese comics.",
        files: &[
            File::model(MANGA_OCR, MANGA_OCR_REV, "config.json", 77_546),
            File::model(MANGA_OCR, MANGA_OCR_REV, "model.safetensors", 462_959_024),
            File::model(MANGA_OCR, MANGA_OCR_REV, "preprocessor_config.json", 228),
            File::model(MANGA_OCR, MANGA_OCR_REV, "vocab.txt", 24_072),
        ],
    },
    Model {
        id: "hayai-ocr",
        kind: Kind::Reader,
        runtimes: false,
        name: "Korean, Chinese and others",
        note: "Hayai OCR, which reads Korean, Chinese, Japanese and English.",
        files: &[
            File::model(HAYAI_OCR, HAYAI_OCR_REV, "config.json", 342),
            File::model(HAYAI_OCR, HAYAI_OCR_REV, "model.safetensors", 622_502_784),
            File::model(HAYAI_OCR, HAYAI_OCR_REV, "tokenizer.json", 1_247_253),
        ],
    },
    Model {
        id: "qwen3.5-4b",
        kind: Kind::Translator,
        runtimes: false,
        name: "Qwen 3.5 4B",
        note: "The quickest. Runs well on most computers.",
        files: &[
            File::model(QWEN_4B, QWEN_4B_REV, "Qwen3.5-4B-UD-Q4_K_XL.gguf", 2_912_109_728),
            File::model(QWEN_4B, QWEN_4B_REV, "mmproj-F16.gguf", 672_423_616),
        ],
    },
    Model {
        id: "gemma4-e4b-it",
        kind: Kind::Translator,
        runtimes: false,
        name: "Gemma 4 E4B",
        note: "Translates more naturally. Needs more memory.",
        files: &[
            File::model(GEMMA_E4B, GEMMA_E4B_REV, "gemma-4-E4B-it-qat-UD-Q4_K_XL.gguf", 4_215_695_776),
            File::model(GEMMA_E4B, GEMMA_E4B_REV, "mmproj-F16.gguf", 990_372_672),
        ],
    },
    Model {
        id: "gemma4-12b-it",
        kind: Kind::Translator,
        runtimes: false,
        name: "Gemma 4 12B",
        note: "Translates best. Needs a strong GPU and plenty of memory.",
        files: &[
            File::model(GEMMA_12B, GEMMA_12B_REV, "gemma-4-12B-it-qat-UD-Q4_K_XL.gguf", 6_716_356_800),
            File::model(GEMMA_12B, GEMMA_12B_REV, "mmproj-F16.gguf", 175_115_840),
        ],
    },
    Model {
        id: "siglip2",
        kind: Kind::Embedder,
        runtimes: false,
        name: "Picture and word matcher",
        note: "SigLIP 2 (base, 256 px, half precision: its 8-bit version sees noticeably worse). Learns your tags from what you say yes and no to, and finds pictures from words in any language.",
        files: &[
            File::model(SIGLIP, SIGLIP_REV, SIGLIP_VISION, 186_131_676),
            File::model(SIGLIP, SIGLIP_REV, SIGLIP_TEXT, 564_862_230),
            File::model(SIGLIP, SIGLIP_REV, SIGLIP_TOKENIZER, 34_363_039),
        ],
    },
    Model {
        id: "pixai",
        kind: Kind::Tagger,
        runtimes: false,
        name: "Anime tagger",
        note: "PixAI Tagger v0.9: names what is in anime and manga pictures as tags, characters included.",
        files: &[File::model(PIXAI, PIXAI_REV, PIXAI_MODEL, 1_271_365_854), File::model(PIXAI, PIXAI_REV, PIXAI_TAGS, 596_868)],
    },
    Model {
        id: "cutout",
        kind: Kind::Cutout,
        runtimes: false,
        name: "Sticker cutter",
        note: "BiRefNet lite: finds the subjects of a picture, so Scrapbook can cut them out as stickers.",
        files: &[File::model(CUTOUT, CUTOUT_REV, CUTOUT_MODEL, 224_005_088)],
    },
    Model {
        id: "faces",
        kind: Kind::Faces,
        runtimes: false,
        name: "Face finder",
        note: "Finds faces in photos (SCRFD) and tells whose they are (AuraFace, Apache 2.0): People's real people. Runs on this computer.",
        files: &[File::model(AURAFACE, AURAFACE_REV, SCRFD_MODEL, 16_923_827), File::model(AURAFACE, AURAFACE_REV, AURAFACE_MODEL, 260_694_151)],
    },
    Model {
        id: "characters",
        kind: Kind::Faces,
        runtimes: false,
        name: "Character finder",
        note: "Finds faces in drawings (deepghs' anime face detector, MIT) and tells which character they are (CCIP): People's characters. Runs on this computer.",
        files: &[File::model(ANIME_FACE, ANIME_FACE_REV, ANIME_FACE_MODEL, 44_583_229), File::model(CCIP, CCIP_REV, CCIP_MODEL, 383_591_416)],
    },
];

/// What the GPU runtimes take on a Mac (Torch, llama.cpp and stable-diffusion.cpp for Metal).
/// Elsewhere it depends on the graphics card, so it isn't known until they download.
const RUNTIMES_SIZE: Option<u64> = if cfg!(target_os = "macos") { Some(395_742_840) } else { None };

pub fn find(id: &str) -> Result<&'static Model> {
    all().into_iter().find(|m| m.id == id).with_context(|| format!("unknown model {id}"))
}

/// Koharu installs the runtimes the first time they are started; this marks that it happened.
fn runtimes_marker() -> PathBuf {
    Store::root().join(".runtimes")
}

/// Where the engine's inpainter (Koharu's manga LaMa) is kept.
pub fn lama_file() -> PathBuf {
    File::model(LAMA, LAMA_REV, "lama-manga.safetensors", 0).path()
}

/// The GPU runtimes are installed (starting them then downloads nothing).
pub fn runtimes_installed() -> bool {
    runtimes_marker().is_file()
}

/// Where the models converted for the GPU are: by `tools/tag_gpu.py` (`siglip2-vision.pt`, `pixai.pt`)
/// and `tools/face_gpu.py` (the four face models): `QUIRE_GPU_MODELS`, else a checkout's own
/// `target/gpu`. Until they are published they are local; without them those models run on the CPU.
fn gpu_dir() -> PathBuf {
    std::env::var_os("QUIRE_GPU_MODELS").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target").join("gpu"))
}

/// One of the models converted for the GPU, when it is there.
pub fn gpu_file(name: &str) -> Option<PathBuf> {
    Some(gpu_dir().join(name)).filter(|p| p.is_file())
}

/// Any model converted for the GPU is there.
pub fn any_gpu_file() -> bool {
    std::fs::read_dir(gpu_dir()).is_ok_and(|d| d.flatten().any(|e| e.path().extension().is_some_and(|x| x == "pt")))
}

impl Model {
    /// It needs the GPU runtimes: the text tools' shared parts, and a plugin's model that says so.
    pub fn needs_runtimes(&self) -> bool {
        self.kind == Kind::Base || self.runtimes
    }

    pub fn downloaded(&self) -> bool {
        self.files.iter().all(File::exists) && (!self.needs_runtimes() || runtimes_marker().is_file())
    }

    /// Download size, when known: a plugin's model that needs the runtimes includes them until they are there.
    fn size(&self) -> Option<u64> {
        let files: u64 = self.files.iter().map(|f| f.size).sum();
        match self.kind {
            Kind::Base => RUNTIMES_SIZE.map(|r| r + files),
            Kind::Plugin if self.runtimes && !runtimes_marker().is_file() => RUNTIMES_SIZE.map(|r| r + files),
            _ => Some(files),
        }
    }

    /// Where its files are, in the order `files` lists them.
    pub fn paths(&self) -> Vec<PathBuf> {
        self.files.iter().map(File::path).collect()
    }
}

#[derive(Serialize)]
pub struct Listed {
    id: &'static str,
    kind: Kind,
    name: &'static str,
    note: &'static str,
    size: Option<u64>,
    downloaded: bool,
}

pub fn list() -> Vec<Listed> {
    all()
        .into_iter()
        .map(|m| Listed { id: m.id, kind: m.kind, name: m.name, note: m.note, size: m.size(), downloaded: m.downloaded() })
        .collect()
}

/// What the store keeps at its top, as Koharu and this engine name it: the downloads (`hugging-face`),
/// the runtimes (`torch`, `llama`, `diffusion`, and `cuda` or `rocm` for a graphics card that needs
/// them), the files put in by hand (`local`) and the mark that the runtimes are in. A stopped
/// download's half-written files are inside these (`.tmp…` beside the file, `.install-…` beside a
/// runtime). The store may be a folder the user chose with other things in it: only these are its own.
const STORE_ENTRIES: &[&str] = &["hugging-face", "torch", "llama", "diffusion", "cuda", "rocm", "local", ".runtimes"];

/// The runtimes' folders, where a stopped install leaves its `.install-…` folder.
const RUNTIME_DIRS: &[&str] = &["torch", "llama", "diffusion", "cuda", "rocm"];

/// Bytes the store takes on disk.
pub fn used() -> u64 {
    used_in(Store::root())
}

fn used_in(root: &Path) -> u64 {
    fn walk(dir: &Path) -> u64 {
        let Ok(entries) = std::fs::read_dir(dir) else { return 0 };
        entries
            .flatten()
            .map(|e| match e.file_type() {
                Ok(t) if t.is_dir() => walk(&e.path()),
                Ok(t) if t.is_file() => e.metadata().map(|m| m.len()).unwrap_or(0),
                _ => 0,
            })
            .sum()
    }
    STORE_ENTRIES.iter().map(|name| walk(&root.join(name))).sum()
}

/// How far a download has got, over all of its files.
#[derive(Default)]
struct Tally {
    /// Bytes of the downloads that have finished.
    done: u64,
    /// Download id -> (completed, total) while it runs.
    running: HashMap<u64, (u64, u64)>,
    /// Still to come after the running ones: the files not started yet.
    ahead: u64,
    name: String,
}

impl Tally {
    fn completed(&self) -> u64 {
        self.done + self.running.values().map(|(c, _)| c).sum::<u64>()
    }

    fn total(&self) -> u64 {
        (self.done + self.running.values().map(|(_, t)| t).sum::<u64>() + self.ahead).max(self.completed())
    }
}

/// Download what these models need (and for a text reader or language model
/// the text tools' shared parts, which every use of them needs), reporting
/// `(completed, total, file)` in bytes as it goes.
pub async fn download(ids: &[String], report: impl Fn(u64, u64, &str) + Send + Sync + 'static) -> Result<()> {
    let mut wanted = Vec::new();
    for id in ids {
        let model = find(id)?;
        if let Some(f) = model.files.iter().find(|f| f.repository.is_empty() && !f.exists()) {
            bail!("{} isn't published for download yet: put {} in {}", model.name, f.name, f.local().map(|p| p.parent().map(|d| d.display().to_string()).unwrap_or_default()).unwrap_or_default());
        }
        if matches!(model.kind, Kind::Reader | Kind::Translator) && !wanted.iter().any(|m: &&Model| m.kind == Kind::Base) {
            wanted.push(find("base")?);
        }
        if !wanted.iter().any(|m| m.id == model.id) {
            wanted.push(model);
        }
    }
    clean();
    let files: Vec<&File> = wanted.iter().flat_map(|m| m.files).filter(|f| !f.exists()).collect();
    // Only for models that run on them: the ONNX ones (tags, stickers) don't.
    let runtimes = wanted.iter().any(|m| m.needs_runtimes()) && !runtimes_marker().is_file();
    let needed = files.iter().map(|f| f.size).sum::<u64>() + if runtimes { RUNTIMES_SIZE.unwrap_or(0) } else { 0 };
    // Refused before it starts, rather than stopped by a full disk partway with the disk left full.
    if let Ok(free) = fs4::available_space(Store::root())
        && needed > free
    {
        bail!("this needs {} and {} is free where the models are kept ({}): free some space, or keep the models in another folder", gb(needed), gb(free), Store::root().display());
    }

    let tally = Arc::new(Mutex::new(Tally { ahead: needed, ..Tally::default() }));
    let report = Arc::new(report);
    let listener = {
        use koharu_runtime::download::{Event as D, subscribe};
        let mut events = subscribe();
        let tally = tally.clone();
        let report = report.clone();
        tokio::spawn(async move {
            let mut last = Instant::now() - Duration::from_secs(1);
            loop {
                let event = match events.recv().await {
                    Ok(event) => event,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(_) => break,
                };
                let mut t = tally.lock().unwrap_or_else(|p| p.into_inner());
                match event {
                    D::Progress { id, name, completed, total } => {
                        t.running.insert(id, (completed, total));
                        t.name = name;
                    }
                    D::Finished { id } => {
                        if let Some((_, total)) = t.running.remove(&id) {
                            t.done += total;
                        }
                    }
                    D::Failed { id, .. } => {
                        t.running.remove(&id);
                    }
                    D::Started { name, .. } => t.name = name,
                }
                if last.elapsed() >= Duration::from_millis(250) {
                    last = Instant::now();
                    report(t.completed(), t.total(), &t.name);
                }
            }
        })
    };

    let result = async {
        if runtimes {
            // Starting the runtimes installs them; their downloads report their own sizes.
            tally.lock().unwrap_or_else(|p| p.into_inner()).ahead -= RUNTIMES_SIZE.unwrap_or(0);
            koharu_ml::init().await.context("could not download the GPU runtimes")?;
            std::fs::write(runtimes_marker(), b"").context("could not note the runtimes as installed")?;
        }
        for file in &files {
            tally.lock().unwrap_or_else(|p| p.into_inner()).ahead -= file.size;
            file.hf().resolve().await.with_context(|| format!("could not download {}", file.name))?;
        }
        Ok::<(), anyhow::Error>(())
    }
    .await;
    listener.abort();
    if result.is_err() {
        // A download that failed leaves nothing half-written, as one stopped does.
        clean();
    }
    let t = tally.lock().unwrap_or_else(|p| p.into_inner());
    if result.is_ok() {
        report(t.total(), t.total(), "");
    }
    result
}

/// Bytes as the user reads them.
fn gb(bytes: u64) -> String {
    format!("{:.1} GB", bytes as f64 / 1e9)
}

/// Delete a model's files, or with "all" everything that is the store's own (`STORE_ENTRIES`).
pub fn remove(id: &str) -> Result<()> {
    if id == "all" {
        return remove_all(Store::root());
    }
    let model = find(id)?;
    if model.kind == Kind::Base {
        bail!("the shared parts are needed by every model; remove everything instead");
    }
    let root = Store::root().canonicalize().with_context(|| format!("could not find {}", Store::root().display()))?;
    for file in model.files {
        if let Some(path) = file.local() {
            bail!("{} was put in {} by hand, not downloaded; it is left where it is", file.name, path.parent().map(|d| d.display().to_string()).unwrap_or_default());
        }
        // A file another downloaded model also uses stays (a plugin's model may list the text tools' LaMa, say).
        let shared = all().into_iter().any(|m| m.id != model.id && m.downloaded() && m.files.iter().any(|f| f.path() == file.path()));
        if shared {
            continue;
        }
        let path = inside(&root, &file.path())?;
        if path.is_file() {
            std::fs::remove_file(&path).with_context(|| format!("could not delete {}", path.display()))?;
        }
        if file.exists() {
            bail!("{} is somewhere this engine doesn't expect; Koharu's store layout has changed", file.name);
        }
        // Folders left empty go too, up to the store (the path's folders are real ones, so this
        // compares like with like).
        let mut dir = path.parent();
        while let Some(d) = dir.filter(|d| d.starts_with(&root) && *d != root) {
            if std::fs::remove_dir(d).is_err() {
                break;
            }
            dir = d.parent();
        }
    }
    Ok(())
}

/// Delete the store's own entries in `root`, and nothing else that is there.
fn remove_all(root: &Path) -> Result<()> {
    for name in STORE_ENTRIES {
        let path = root.join(name);
        // Not followed: a link is deleted, not what it points to.
        let gone = match std::fs::symlink_metadata(&path) {
            Ok(m) if m.is_dir() => std::fs::remove_dir_all(&path),
            Ok(_) => std::fs::remove_file(&path),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => Err(e),
        };
        gone.with_context(|| format!("could not delete {}", path.display()))?;
    }
    Ok(())
}

/// Where `path` really is: `..` taken off by name, and the folders of it that exist followed through
/// links (the last part as it is: a link there is what gets deleted, not what it points to). An error
/// unless that is inside `root`, which is a real path itself. The paths of a plugin's model are made
/// from its manifest; whatever it says, nothing outside the store is deleted for it.
fn inside(root: &Path, path: &Path) -> Result<PathBuf> {
    let mut plain = PathBuf::new();
    for part in path.components() {
        match part {
            Component::ParentDir => {
                plain.pop();
            }
            Component::CurDir => {}
            other => plain.push(other),
        }
    }
    let outside = || anyhow::anyhow!("{} is outside the models' folder; it is left where it is", path.display());
    let name = plain.file_name().ok_or_else(outside)?.to_owned();
    // The folders that don't exist yet are added back after the real path of those that do.
    let mut folder = plain.parent().ok_or_else(outside)?.to_path_buf();
    let mut missing = Vec::new();
    let real = loop {
        match folder.canonicalize() {
            Ok(real) => break real,
            Err(_) => {
                missing.push(folder.file_name().ok_or_else(outside)?.to_owned());
                folder = folder.parent().ok_or_else(outside)?.to_path_buf();
            }
        }
    };
    let full = missing.into_iter().rev().fold(real, |p, n| p.join(n)).join(name);
    if !full.starts_with(root) || full == root {
        return Err(outside());
    }
    Ok(full)
}

/// Delete what a stopped or failed download left half-written: Koharu stages each file as a `.tmp…`
/// file next to where it goes and renames it when it is complete, and each runtime as an
/// `.install-…` folder next to its own. Plugins' models included.
pub fn clean() {
    let mut dirs: Vec<PathBuf> = all().into_iter().flat_map(|m| m.files).filter(|f| f.local().is_none()).filter_map(|f| f.path().parent().map(PathBuf::from)).collect();
    dirs.sort();
    dirs.dedup();
    for dir in dirs {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            if entry.file_name().to_string_lossy().starts_with(".tmp") {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
    clean_installs(Store::root());
}

/// The runtimes' stopped installs: `.install-…` in a runtime's folder (`cuda/`) or in its release's
/// (`torch/<release>/`).
fn clean_installs(root: &Path) {
    let folders = |dir: &Path| std::fs::read_dir(dir).into_iter().flatten().flatten().filter(|e| e.file_type().is_ok_and(|t| t.is_dir())).collect::<Vec<_>>();
    for name in RUNTIME_DIRS {
        for entry in folders(&root.join(name)) {
            let releases = folders(&entry.path());
            for e in std::iter::once(entry).chain(releases) {
                if e.file_name().to_string_lossy().starts_with(".install-") {
                    let _ = std::fs::remove_dir_all(e.path());
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A folder of the test's own, empty, as its real path.
    fn folder(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("quire-engine-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir.canonicalize().unwrap()
    }

    #[test]
    fn removing_everything_leaves_what_isnt_the_stores() {
        let root = folder("all");
        let snapshot = root.join("hugging-face/models/a--b/snapshots/c");
        std::fs::create_dir_all(&snapshot).unwrap();
        std::fs::write(snapshot.join("model.pt"), [0; 100]).unwrap();
        std::fs::create_dir_all(root.join("torch/release/.install-1")).unwrap();
        std::fs::write(root.join("torch/release/.install-1/part"), [0; 10]).unwrap();
        std::fs::write(root.join(".runtimes"), b"").unwrap();
        // The user's own, in a folder they chose for the models.
        std::fs::write(root.join("holiday.jpg"), [0; 1000]).unwrap();
        std::fs::create_dir(root.join("Pictures")).unwrap();
        assert_eq!(used_in(&root), 110);
        clean_installs(&root);
        assert_eq!(used_in(&root), 100);
        remove_all(&root).unwrap();
        assert_eq!(used_in(&root), 0);
        assert!(!root.join("hugging-face").exists() && !root.join("torch").exists() && !root.join(".runtimes").exists());
        assert!(root.join("holiday.jpg").is_file() && root.join("Pictures").is_dir());
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_declared_models_files_can_only_be_in_the_store() {
        let declare = |id: &str, repository: &str, revision: &str, name: &str| declare_one(serde_json::from_value(serde_json::json!({ "plugin": "p", "id": id, "name": "M", "files": [{ "repository": repository, "revision": revision, "name": name }] })).unwrap());
        let commit = "0123456789abcdef0123456789abcdef01234567";
        assert!(declare("t-fine", "owner/name", commit, "sub/model.pt").is_ok());
        assert!(declare("t-revision", "owner/name", "../../..", "model.pt").is_err());
        assert!(declare("t-branch", "owner/name", "main", "model.pt").is_err());
        assert!(declare("t-repository", "owner/..", commit, "model.pt").is_err());
        assert!(declare("t-absolute-repository", "/etc", commit, "model.pt").is_err());
        assert!(declare("t-absolute", "owner/name", commit, "/etc/passwd").is_err());
        assert!(declare("t-up", "owner/name", commit, "a/../../b").is_err());
        assert!(declare("..", "", "", "model.pt").is_err());
        assert!(declare("all", "", "", "model.pt").is_err());
        assert!(find("t-fine").is_ok() && find("t-revision").is_err() && find("t-absolute").is_err());
    }

    #[test]
    fn one_model_that_cant_be_read_leaves_the_others_be() {
        let list = serde_json::json!([
            { "plugin": "p", "id": "t-bad", "name": "M", "files": [{ "name": "model.pt", "size": "big" }] },
            { "plugin": "p", "id": "base", "name": "M", "files": [] },
            { "plugin": "p", "id": "t-good", "name": "M", "files": [{ "name": "model.pt" }] },
        ]);
        declare(&list.to_string()).unwrap();
        assert!(find("t-bad").is_err() && find("t-good").is_ok());
        assert!(declare("{}").is_err());
    }

    #[test]
    fn nothing_outside_the_store_is_deleted() {
        let root = folder("inside");
        let models = root.join("hugging-face/models");
        std::fs::create_dir_all(&models).unwrap();
        let file = models.join("a--b/snapshots/c/model.pt");
        assert_eq!(inside(&root, &file).unwrap(), file);
        assert!(inside(&root, &models.join("a--b/snapshots/../../../../../etc/passwd")).is_err());
        assert!(inside(&root, Path::new("/etc/passwd")).is_err());
        assert!(inside(&root, &root).is_err());
        // A link in the store to a folder outside it.
        #[cfg(unix)]
        {
            let away = folder("away");
            std::os::unix::fs::symlink(&away, models.join("link")).unwrap();
            assert!(inside(&root, &models.join("link/model.pt")).is_err());
            std::fs::remove_dir_all(&away).unwrap();
        }
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_plugin_updates_its_own_models_and_no_other_plugins() {
        let declare_one = |plugin: &str, name: &str| super::declare_one(serde_json::from_value(serde_json::json!({ "plugin": plugin, "id": "t-mine", "name": name, "files": [{ "name": "model.pt" }] })).unwrap());
        declare_one("a", "First").unwrap();
        declare_one("a", "Second").unwrap();
        assert_eq!(find("t-mine").unwrap().name, "Second");
        assert!(declare_one("b", "Theirs").is_err());
        assert_eq!(find("t-mine").unwrap().name, "Second");
    }
}
