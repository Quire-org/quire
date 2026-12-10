//! Tags: the tags document, the tag index (what the models know of each picture, its files and
//! journals), its views, similarity, each tag's learning and its suggestions, and the indexing run.

use crate::documents::{doc_names, load_json, save_json};
use crate::media::{self, MediaItem};
use crate::video::{video_frames, video_input};
use crate::{blocking, engine, fsx, pdf, preview, versions, with_ctx, with_ctx_read, VS, VaultLock, VaultState};
use quire_tags::{learn, tagindex};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::Manager;

/* ---------------- tags ---------------- */

/// Set while an indexing job should stop at the next item, or hold before it; and while one runs.
#[derive(Default)]
pub struct IndexState(std::sync::atomic::AtomicBool, std::sync::atomic::AtomicBool, std::sync::atomic::AtomicBool);

/// Clears "a run is going" however the run ends.
struct Running<'a>(&'a std::sync::atomic::AtomicBool);

impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.0.store(false, std::sync::atomic::Ordering::SeqCst);
    }
}

#[derive(Clone, Serialize)]
pub(crate) struct IndexProgress {
    done: usize,
    total: usize,
    current: String,
    /// The item being indexed, for a preview.
    key: Option<String>,
}

#[derive(Clone, Serialize)]
pub(crate) struct IndexedItem {
    key: String,
    embedding: Option<Vec<f32>>,
    tags: Option<Vec<(usize, f32)>>,
    error: Option<String>,
}

/// Tags and what the models know of each item: with the library, inside the vault when there is one.
#[tauri::command]
pub(crate) async fn load_tags(vs: VS<'_>, root: String) -> Result<serde_json::Value, String> {
    let vs = vs.share();
    blocking(move || read_tags(&vs, &root)).await
}

/// The tags, read whatever became of the tag index: an older tags file still carrying the model maps is
/// split first, and an index that can't be had (its drive not answering) doesn't keep the tags from
/// being read. Beside a locked vault neither is.
pub(crate) fn read_tags(vs: &VaultLock, root: &str) -> Result<serde_json::Value, String> {
    if let Err(e) = ensure_tag_index(vs, Path::new(root)) {
        if e == fsx::LOCKED {
            return Err(e);
        }
        eprintln!("[tags] the tag index wasn't read: {e}");
    }
    load_json(vs, root, "tags")
}

#[tauri::command]
pub(crate) async fn save_tags(vs: VS<'_>, root: String, mut data: serde_json::Value) -> Result<(), String> {
    let vs = vs.share();
    blocking(move || {
        // The model maps live in the tag index; never back in here.
        let _ = tagindex::split_old(&mut data);
        save_json(&vs, &root, "tags", &data)?;
        TAGS_GENERATION.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        Ok(())
    })
    .await
}

/* ---------------- tag index: what the models know, similarity and learning ---------------- */

/// The tag index of the opened folder, in memory while it is open.
static TAG_INDEX: Mutex<Option<tagindex::Index>> = Mutex::new(None);

static TAG_INDEX_LOADING: Mutex<()> = Mutex::new(());

pub(crate) fn tag_index_lock() -> std::sync::MutexGuard<'static, Option<tagindex::Index>> {
    TAG_INDEX.lock().unwrap_or_else(|p| p.into_inner())
}

/// The two files of the index: its JSON half, and its vectors.
const INDEX_FILES: (&str, &str) = ("tagindex", "tagvectors");

/// What earlier versions kept while they remade the index with newer models, and the one it replaced:
/// made with models the app doesn't have any more, so of no use. Gone as the index loads.
const EARLIER_INDEX_FILES: [&str; 4] = ["tagindex-next", "tagvectors-next", "tagindex-old", "tagvectors-old"];

/// The index's journal number `seq` (see `tagindex::Change`): changes since its last full save.
fn journal_name(seq: u64) -> String {
    format!("tagjournal.{seq}")
}

/// Journals after `from` that may hold changes: they run on with no gaps but quiet stretches.
const JOURNAL_LOOKAHEAD: u64 = 16;

/// The index from its files, with what its journals hold since they were saved made again.
fn read_index(ctx: &fsx::Ctx, root: &Path) -> Result<Option<tagindex::Index>, String> {
    let (json, vectors) = INDEX_FILES;
    let Some(text) = ctx.load_meta(json)? else { return Ok(None) };
    let f: tagindex::IndexFile = serde_json::from_str(&text).map_err(|e| format!("tag index: {e}"))?;
    let bytes = ctx.load_meta_bytes(vectors)?;
    let mut ix = tagindex::Index::from_files(root, f, bytes.as_deref());
    replay_journals(ctx, &mut ix)?;
    Ok(Some(ix))
}

fn replay_journals(ctx: &fsx::Ctx, ix: &mut tagindex::Index) -> Result<(), String> {
    let mut seq = ix.saved_journal;
    let mut quiet = 0;
    while quiet < JOURNAL_LOOKAHEAD {
        let records = ctx.load_meta_records(&journal_name(seq))?;
        if records.is_empty() {
            quiet += 1;
        } else {
            quiet = 0;
            for r in records {
                if let Ok(change) = serde_json::from_slice::<tagindex::Change>(&r) {
                    ix.apply(change);
                }
            }
            ix.journal = seq;
        }
        seq += 1;
    }
    Ok(())
}

/// The tag index's documents there are: its two halves and its journals (none set aside before).
fn index_docs(ctx: &fsx::Ctx) -> Vec<String> {
    doc_names(ctx).into_iter().filter(|n| (n == INDEX_FILES.0 || n == INDEX_FILES.1 || n.starts_with("tagjournal.")) && !n.contains(".broken")).collect()
}

/// Journals that a full save holds now: gone.
fn drop_journals(ctx: &fsx::Ctx, from: u64, to: u64) -> Result<(), String> {
    (from..to).try_for_each(|seq| ctx.remove_meta(&journal_name(seq)))
}

/// Write a change to the index's journal at once (a crash loses at most the picture it was on).
fn journal(vs: &VaultLock, root: &Path, seq: u64, change: &tagindex::Change) -> Result<(), String> {
    let bytes = serde_json::to_vec(change).map_err(|e| e.to_string())?;
    with_ctx(vs, root, |ctx| ctx.append_meta_record(&journal_name(seq), &bytes))
}

fn write_index(ctx: &fsx::Ctx, ix: &tagindex::Index) -> Result<(), String> {
    let (json, vectors) = INDEX_FILES;
    let (file, bytes) = ix.to_files();
    // The vectors first: a JSON half never names models whose vectors aren't there.
    ctx.save_meta_bytes(vectors, &bytes)?;
    ctx.save_meta(json, &serde_json::to_string(&file).map_err(|e| e.to_string())?)
}

/// Load the folder's tag index if it isn't the one in memory (saving the one that was). An older
/// library kept the model maps in the tags file: they move to the index once, the new file written
/// before the tags file loses them, and the file as it was kept beside them. What an earlier version
/// left of a remade index goes (`EARLIER_INDEX_FILES`).
fn ensure_tag_index(vs: &VaultLock, root: &Path) -> Result<(), String> {
    let _one = TAG_INDEX_LOADING.lock().unwrap_or_else(|p| p.into_inner());
    if tag_index_lock().as_ref().is_some_and(|i| i.root == root) {
        return Ok(());
    }
    flush_tag_index(vs, true)?;
    let current = with_ctx(vs, root, |ctx| -> Result<tagindex::Index, String> {
        for name in EARLIER_INDEX_FILES {
            ctx.remove_meta(name)?;
        }
        match read_index(ctx, root) {
            Ok(Some(ix)) => return Ok(ix),
            Ok(None) => {}
            Err(e) if e == fsx::LOCKED => return Err(e),
            // One that won't read (cut short, from a newer build, not decrypting) is set aside, its
            // journals with it, and a new one starts: what the models know is made again by indexing,
            // and the tags themselves are in their own file. One that can't even be set aside (its drive
            // not answering) stays as it is, and is not written over.
            Err(e) => {
                eprintln!("[tags] the tag index won't read ({e}): set aside, a new one starts");
                for name in index_docs(ctx) {
                    ctx.set_aside_meta(&name);
                }
                if !index_docs(ctx).is_empty() {
                    return Err(format!("the tag index won't read ({e}) and couldn't be set aside"));
                }
                return Ok(tagindex::Index::from_file(root, Default::default()));
            }
        }
        let Some(text) = ctx.load_meta("tags")? else { return Ok(tagindex::Index::from_file(root, Default::default())) };
        let mut tags: serde_json::Value = serde_json::from_str(&text).map_err(|e| format!("tags: {e}"))?;
        let Some(f) = tagindex::split_old(&mut tags) else { return Ok(tagindex::Index::from_file(root, Default::default())) };
        let ix = tagindex::Index::from_file(root, f);
        ctx.save_meta("tags-before-split", &text)?;
        write_index(ctx, &ix)?;
        ctx.save_meta("tags", &serde_json::to_string(&tags).map_err(|e| e.to_string())?)?;
        Ok(ix)
    })?;
    *tag_index_lock() = Some(current);
    Ok(())
}

/// Run `f` on the folder's tag index.
fn with_tag_index<T>(vs: &VaultLock, root: &Path, f: impl FnOnce(&mut tagindex::Index) -> T) -> Result<T, String> {
    ensure_tag_index(vs, root)?;
    let mut g = tag_index_lock();
    let ix = g.as_mut().filter(|i| i.root == root).ok_or("the tag index changed folders")?;
    Ok(f(ix))
}

/// Save the tag index if it changed: now (`force`), or once it hasn't been saved for a while (the
/// longer, the bigger its vectors are: a long run doesn't rewrite a large file every few seconds).
/// The journals are written after every change, so a full save can wait longer as the vectors grow.
pub(crate) fn flush_tag_index(vs: &VaultLock, force: bool) -> Result<(), String> {
    {
        let (root, file, bytes, journals) = {
            let mut g = tag_index_lock();
            let Some(ix) = g.as_mut() else { return Ok(()) };
            let after = std::time::Duration::from_secs(60.max((ix.weight() / 1_000_000) as u64));
            let due = if force { ix.dirty() } else { ix.due(after) };
            if !due {
                return Ok(());
            }
            // Changes from now on go to a new journal; the full save holds the ones before.
            ix.journal += 1;
            let (file, bytes) = ix.to_files();
            ix.mark_saved();
            let journals = (ix.saved_journal, ix.journal);
            (ix.root.clone(), file, bytes, journals)
        };
        let (json, vectors) = INDEX_FILES;
        let saved = with_ctx(vs, &root, |ctx| {
            ctx.save_meta_bytes(vectors, &bytes)?;
            ctx.save_meta(json, &serde_json::to_string(&file).map_err(|e| e.to_string())?)?;
            drop_journals(ctx, journals.0, journals.1)
        });
        let mut g = tag_index_lock();
        if let Some(ix) = g.as_mut().filter(|i| i.root == root) {
            match saved {
                Ok(()) => ix.saved_journal = ix.saved_journal.max(journals.1),
                Err(_) => ix.mark_dirty(),
            }
        }
        saved?;
    }
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TagIndexView {
    auto: std::collections::HashMap<String, Vec<(u32, f32)>>,
    indexed: std::collections::HashMap<String, tagindex::Stamp>,
    embedded: usize,
    /// The models the index was made with: its picture-and-word matcher ("" while empty), and the
    /// anime tagger its words are from ("" when none has looked yet).
    embedder: String,
    tagger: String,
}

/// The tagger's words and what is indexed, for the frontend (the embeddings stay here).
#[tauri::command]
pub(crate) async fn tags_index_load(vs: VS<'_>, root: String) -> Result<TagIndexView, String> {
    let vs = vs.share();
    // The first call reads the index (its vectors run to hundreds of megabytes) from the library.
    blocking(move || {
        with_tag_index(&vs, Path::new(&root), |ix| TagIndexView { auto: ix.auto.clone(), indexed: ix.indexed.clone(), embedded: ix.len(), embedder: ix.embedder.clone(), tagger: ix.tagger.clone() })
    })
    .await
}

/// Files or folders that moved: version links follow them (see `versions::follow`).
#[tauri::command]
pub(crate) async fn versions_follow(vs: VS<'_>, root: String, pairs: Vec<(String, String)>) -> Result<(), String> {
    let vs = vs.share();
    blocking(move || with_ctx(&vs, Path::new(&root), |ctx| versions::follow(ctx, &pairs).map(|_| ()))).await
}

/// Files gone for good (purged, deleted): the tag index forgets them.
#[tauri::command]
pub(crate) async fn tags_index_forget(vs: VS<'_>, root: String, keys: Vec<String>) -> Result<(), String> {
    let vs = vs.share();
    blocking(move || {
        let changes: Vec<tagindex::Change> = keys.iter().map(|k| tagindex::Change::Forget { key: k.clone() }).collect();
        let forget = |ix: &mut tagindex::Index| {
            keys.iter().for_each(|k| ix.forget(k));
            ix.journal
        };
        let root = PathBuf::from(root);
        let seq = with_tag_index(&vs, &root, forget)?;
        changes.iter().try_for_each(|c| journal(&vs, &root, seq, c))?;
        flush_tag_index(&vs, false)
    })
    .await
}

#[tauri::command]
pub(crate) async fn tags_index_rename(vs: VS<'_>, root: String, pairs: Vec<(String, String)>) -> Result<(), String> {
    let vs = vs.share();
    blocking(move || {
        let changes: Vec<tagindex::Change> = pairs.iter().map(|(from, to)| tagindex::Change::Rename { from: from.clone(), to: to.clone() }).collect();
        let rename = |ix: &mut tagindex::Index| {
            pairs.iter().for_each(|(a, b)| ix.rename(a, b));
            ix.journal
        };
        let root = PathBuf::from(root);
        let seq = with_tag_index(&vs, &root, rename)?;
        changes.iter().try_for_each(|c| journal(&vs, &root, seq, c))?;
        flush_tag_index(&vs, false)
    })
    .await
}

/// Files whose size or time changed but not their content (see `Index::restamp`).
#[tauri::command]
pub(crate) async fn tags_index_restamp(vs: VS<'_>, root: String, stamps: Vec<(String, u64, u64)>) -> Result<(), String> {
    let vs = vs.share();
    blocking(move || {
        let changes: Vec<tagindex::Change> = stamps.iter().map(|(k, s, m)| tagindex::Change::Restamp { key: k.clone(), stamp: tagindex::Stamp { s: *s, m: *m } }).collect();
        let stamp = |ix: &mut tagindex::Index| {
            stamps.iter().for_each(|(k, s, m)| ix.restamp(k, tagindex::Stamp { s: *s, m: *m }));
            ix.journal
        };
        let root = PathBuf::from(root);
        let seq = with_tag_index(&vs, &root, stamp)?;
        changes.iter().try_for_each(|c| journal(&vs, &root, seq, c))?;
        flush_tag_index(&vs, false)
    })
    .await
}

/// The items most like any of the queries, best first (`parts`: an item's crops and frames count too).
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub(crate) async fn tags_rank(vs: VS<'_>, root: String, queries: Vec<tagindex::Query>, candidates: Option<Vec<String>>, groups: tagindex::Groups, skip: Vec<String>, min: f32, limit: usize, parts: Option<bool>) -> Result<Vec<(String, f32)>, String> {
    let vs = vs.share();
    blocking(move || {
        let skip: std::collections::HashSet<String> = skip.into_iter().collect();
        with_tag_index(&vs, Path::new(&root), |ix| ix.rank(&queries, candidates.as_deref(), &groups, &skip, min, limit, parts.unwrap_or(false)))
    })
    .await
}

/// Each item's likeness to each of some vectors (text prompts, say).
#[tauri::command]
pub(crate) async fn tags_scores(vs: VS<'_>, root: String, keys: Vec<String>, vectors: Vec<Vec<f32>>, groups: tagindex::Groups) -> Result<Vec<Option<Vec<f32>>>, String> {
    let vs = vs.share();
    blocking(move || with_tag_index(&vs, Path::new(&root), |ix| ix.scores(&keys, &vectors, &groups))).await
}

/// What the tags file says, as learning needs it: what carries each tag, what was turned down, and the
/// pages that stand for each album. Read again whenever the tags are saved.
#[derive(Default)]
pub(crate) struct TagsView {
    pub(crate) root: PathBuf,
    generation: u64,
    by_tag: std::collections::HashMap<String, Vec<String>>,
    denied: std::collections::HashMap<String, Vec<String>>,
    groups: tagindex::Groups,
    /// Bucket folders: their tags follow where a picture is, never suggested, never learned.
    places: std::collections::HashSet<String>,
}

/// Bumped on every save of the tags: the learning view is read again.
static TAGS_GENERATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

pub(crate) static TAGS_VIEW: Mutex<Option<std::sync::Arc<TagsView>>> = Mutex::new(None);

fn tags_view(vs: &VaultLock, root: &Path) -> Result<std::sync::Arc<TagsView>, String> {
    let generation = TAGS_GENERATION.load(std::sync::atomic::Ordering::Relaxed);
    if let Some(v) = TAGS_VIEW.lock().unwrap_or_else(|p| p.into_inner()).as_ref().filter(|v| v.root == root && v.generation == generation) {
        return Ok(v.clone());
    }
    let data = load_json(vs, &root.to_string_lossy(), "tags")?;
    let mut view = TagsView { root: root.to_path_buf(), generation, ..Default::default() };
    if let Some(tags) = data["tags"].as_object() {
        for (key, list) in tags {
            for t in list.as_array().into_iter().flatten().filter_map(|t| t.as_str()) {
                let keys = view.by_tag.entry(t.to_string()).or_default();
                // An empty key holds tags made before anything carries them.
                if !key.is_empty() {
                    keys.push(key.clone());
                }
            }
        }
    }
    if let Some(denied) = data["denied"].as_object() {
        for (tag, keys) in denied {
            view.denied.insert(tag.clone(), keys.as_array().into_iter().flatten().filter_map(|k| k.as_str().map(String::from)).collect());
        }
    }
    view.places = data["places"].as_array().into_iter().flatten().filter_map(|p| p.as_str().map(String::from)).collect();
    if let Some(albums) = data["albums"].as_object() {
        for (album, pages) in albums {
            view.groups.insert(format!("album:{album}"), pages.as_array().into_iter().flatten().filter_map(|k| k.as_str().map(String::from)).collect());
        }
    }
    let view = std::sync::Arc::new(view);
    *TAGS_VIEW.lock().unwrap_or_else(|p| p.into_inner()) = Some(view.clone());
    Ok(view)
}

fn learned() -> std::sync::MutexGuard<'static, learn::Cache> {
    static CACHE: std::sync::LazyLock<Mutex<learn::Cache>> = std::sync::LazyLock::new(Default::default);
    CACHE.lock().unwrap_or_else(|p| p.into_inner())
}

/// Tag names in the pictures' space ("a photo of …"), by model and tag, made by the engine as needed.
type Words = std::collections::HashMap<(String, String), Vec<f32>>;

static WORDS: std::sync::LazyLock<Mutex<Words>> = std::sync::LazyLock::new(Default::default);

/// At most this many new names are put into words per question: the rest come with the next one.
const WORDS_AT_ONCE: usize = 24;

fn words_for(app: &tauri::AppHandle, embedder: &str, tags: &[String]) -> std::collections::HashMap<String, Vec<f32>> {
    let mut out = std::collections::HashMap::new();
    let mut made = 0;
    for t in tags {
        let k = (embedder.to_string(), t.clone());
        if let Some(v) = WORDS.lock().unwrap_or_else(|p| p.into_inner()).get(&k) {
            out.insert(t.clone(), v.clone());
            continue;
        }
        if made >= WORDS_AT_ONCE || embedder.is_empty() {
            continue;
        }
        made += 1;
        let name = t.split_once('/').map_or(t.as_str(), |(_, n)| n).replace(['-', '_'], " ");
        let Ok(v) = engine::embed_text(app, &app.state::<engine::EngineState>(), &format!("a photo of {name}"), embedder) else { break };
        WORDS.lock().unwrap_or_else(|p| p.into_inner()).insert(k, v.clone());
        out.insert(t.clone(), v);
    }
    out
}

/// A tag's examples in one mode (albums, or pictures and videos): what carries it, what was turned down.
fn examples(view: &TagsView, tag: &str, albums: bool) -> (Vec<String>, Vec<String>) {
    let of = |keys: Option<&Vec<String>>| keys.into_iter().flatten().filter(|k| k.starts_with("album:") == albums).cloned().collect::<Vec<_>>();
    (of(view.by_tag.get(tag)), of(view.denied.get(tag)))
}

/// What to compare a tag's examples with: the albums, or every picture and video indexed.
fn others(ix: &tagindex::Index, view: &TagsView, albums: bool) -> Vec<String> {
    if albums { view.groups.keys().cloned().collect() } else { ix.keys().filter(|k| !k.starts_with("album:")).cloned().collect() }
}

/// The models for these tags, trained (several at once) where their examples changed.
fn models_for(ix: &tagindex::Index, view: &TagsView, tags: &[String], albums: bool) -> std::collections::HashMap<String, std::sync::Arc<Option<learn::Model>>> {
    let others = others(ix, view, albums);
    let mode = if albums { "albums" } else { "images" };
    let mut out = std::collections::HashMap::new();
    let mut todo = Vec::new();
    {
        let cache = learned();
        for t in tags {
            let (yes, no) = examples(view, t, albums);
            let id = format!("{mode}|{t}");
            let sig = learn::signature(ix, &yes, &no);
            match cache.lookup(&id, sig) {
                Some(m) => {
                    out.insert(t.clone(), m);
                }
                None => todo.push((t.clone(), id, sig, yes, no)),
            }
        }
    }
    let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4);
    let kinds = learned().kinds(ix);
    let trained: Vec<(String, String, u64, Option<learn::Model>)> = std::thread::scope(|s| {
        let chunks: Vec<_> = todo.chunks(todo.len().div_ceil(threads).max(1)).collect();
        let handles: Vec<_> = chunks
            .into_iter()
            .map(|chunk| {
                let (others, kinds) = (&others, &kinds);
                s.spawn(move || chunk.iter().map(|(t, id, sig, yes, no)| (t.clone(), id.clone(), *sig, learn::train(ix, &view.groups, kinds, t, yes, no, others))).collect::<Vec<_>>())
            })
            .collect();
        handles.into_iter().flat_map(|h| h.join().unwrap_or_default()).collect()
    });
    let mut cache = learned();
    for (t, id, sig, m) in trained {
        out.insert(t, cache.store(id, sig, m));
    }
    out
}

/// One tag's chance for an item.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Chance {
    tag: String,
    p: f32,
    /// Learned from its examples (else from its name).
    examples: bool,
}

/// Tags these items (all pictures, or all albums) may carry, each with how sure: what each tag learned
/// from your yeses and noes, and while it is young its name. The mean over the items, best first.
#[tauri::command]
pub(crate) async fn tags_predict(app: tauri::AppHandle, vs: VS<'_>, root: String, keys: Vec<String>) -> Result<Vec<Chance>, String> {
    let Some(first) = keys.first() else { return Ok(Vec::new()) };
    let albums = first.starts_with("album:");
    let vs = vs.share();
    blocking(move || {
        let root = PathBuf::from(root);
        let view = tags_view(&vs, &root)?;
        let tags: Vec<String> = view.by_tag.keys().filter(|t| !t.split_once('/').is_some_and(|(ty, _)| view.places.contains(ty))).cloned().collect();
        let embedder = with_tag_index(&vs, &root, |ix| ix.embedder.clone())?;
        let young: Vec<String> = tags.iter().filter(|t| examples(&view, t, albums).0.len() < learn::YOUNG).cloned().collect();
        let words = words_for(&app, &embedder, &young);
        // Loaded above (by `with_tag_index`).
        let g = tag_index_lock();
        let ix = g.as_ref().filter(|i| i.root == root).ok_or("the tag index changed folders")?;
        let models = models_for(ix, &view, &tags, albums);
        let groups = &view.groups;
        let mut out = Vec::new();
        for t in &tags {
            let model = models.get(t).and_then(|m| m.as_ref().as_ref());
            let (mut sum, mut n, mut by_examples) = (0.0f32, 0, false);
            for k in &keys {
                let learned = model.and_then(|m| m.logit(ix, k, groups));
                let cos = words.get(t).and_then(|w| ix.likeness(k, groups, w));
                if let Some((p, ex)) = learn::blend(learned, model.map_or(0, |m| m.yes), cos, &ix.embedder) {
                    sum += p;
                    n += 1;
                    by_examples |= ex;
                }
            }
            if n > 0 && sum / n as f32 >= 0.05 {
                out.push(Chance { tag: t.clone(), p: sum / n as f32, examples: by_examples });
            }
        }
        out.sort_by(|a, b| b.p.total_cmp(&a.p));
        Ok(out)
    })
    .await
}

/// One item's chance of carrying a tag.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Candidate {
    key: String,
    p: f32,
    examples: bool,
}

/// What might carry a tag (pictures and videos, or albums), with how sure, best first: at least `min`,
/// `skip` left out (what carries it and what was turned down).
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub(crate) async fn tags_candidates(app: tauri::AppHandle, vs: VS<'_>, root: String, tag: String, albums: bool, skip: Vec<String>, min: f32, limit: usize) -> Result<Vec<Candidate>, String> {
    let vs = vs.share();
    blocking(move || {
        let root = PathBuf::from(root);
        let view = tags_view(&vs, &root)?;
        let embedder = with_tag_index(&vs, &root, |ix| ix.embedder.clone())?;
        let young = examples(&view, &tag, albums).0.len() < learn::YOUNG;
        let words = if young { words_for(&app, &embedder, std::slice::from_ref(&tag)) } else { Default::default() };
        // Loaded above (by `with_tag_index`).
        let g = tag_index_lock();
        let ix = g.as_ref().filter(|i| i.root == root).ok_or("the tag index changed folders")?;
        let models = models_for(ix, &view, std::slice::from_ref(&tag), albums);
        let model = models.get(&tag).and_then(|m| m.as_ref().as_ref());
        let w = words.get(&tag);
        if model.is_none() && w.is_none() {
            return Ok(Vec::new());
        }
        let skip: std::collections::HashSet<String> = skip.into_iter().collect();
        let mut out: Vec<Candidate> = others(ix, &view, albums)
            .into_iter()
            .filter(|k| !skip.contains(k))
            .filter_map(|k| {
                let learned = model.and_then(|m| m.logit(ix, &k, &view.groups));
                let cos = w.and_then(|w| ix.likeness(&k, &view.groups, w));
                let (p, examples) = learn::blend(learned, model.map_or(0, |m| m.yes), cos, &ix.embedder)?;
                (p >= min).then_some(Candidate { key: k, p, examples })
            })
            .collect();
        out.sort_by(|a, b| b.p.total_cmp(&a.p));
        out.truncate(limit);
        Ok(out)
    })
    .await
}

/// Search by words: in the index's own picture-and-word model, crops and frames counting (something
/// small in a picture is found). Albums by their pages when `albums`.
#[tauri::command]
pub(crate) async fn tags_search(app: tauri::AppHandle, vs: VS<'_>, root: String, text: String, albums: bool, limit: usize) -> Result<Vec<(String, f32)>, String> {
    let vs = vs.share();
    blocking(move || {
        let root = PathBuf::from(root);
        let embedder = with_tag_index(&vs, &root, |ix| ix.embedder.clone())?;
        if embedder.is_empty() {
            return Ok(Vec::new());
        }
        let view = tags_view(&vs, &root)?;
        let v = engine::embed_text(&app, &app.state::<engine::EngineState>(), &text, &embedder)?;
        // Where a match starts, by model: SigLIP's cosines run lower than CLIP's.
        let min = if embedder == "siglip2" { 0.06 } else { 0.17 };
        let candidates: Option<Vec<String>> = albums.then(|| view.groups.keys().cloned().collect());
        with_tag_index(&vs, &root, |ix| ix.rank(&[tagindex::Query::Vector(v)], candidates.as_deref(), &view.groups, &Default::default(), min, limit, true))
    })
    .await
}

#[cfg(test)]
mod tag_index_files_tests {
    use super::*;
    use std::fs;
    use std::sync::RwLock;

    #[test]
    fn a_run_killed_between_full_saves_loses_nothing_it_journaled() {
        let root = std::env::temp_dir().join(format!("ms-journal-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let ctx = fsx::Ctx::new(&root, None);
        let stamp = tagindex::Stamp { s: 1, m: 2 };
        let mut ix = tagindex::Index::new(&root, "siglip2", "pixai");
        ix.put("a.jpg", Some(&[1.0, 0.0]), &[], Some(&[]), None, stamp);
        write_index(&ctx, &ix).unwrap();
        // Indexed after the full save, journaled, then the app was killed.
        ix.put("b.jpg", Some(&[0.0, 1.0]), &[vec![1.0, 1.0]], Some(&[(3, 0.7)]), Some(&[0.6, 0.8]), stamp);
        ctx.append_meta_record(&journal_name(ix.journal), &serde_json::to_vec(&ix.put_change("b.jpg").unwrap()).unwrap()).unwrap();
        // A quiet journal or two later, another.
        ix.put("c.jpg", Some(&[0.6, 0.8]), &[], Some(&[]), None, stamp);
        ctx.append_meta_record(&journal_name(ix.journal + 3), &serde_json::to_vec(&ix.put_change("c.jpg").unwrap()).unwrap()).unwrap();
        let back = read_index(&ctx, &root).unwrap().unwrap();
        assert!(back.has("a.jpg") && back.has("b.jpg") && back.has("c.jpg"));
        assert_eq!(back.auto["b.jpg"], vec![(3, 0.7)]);
        assert_eq!(back.parts_of("b.jpg").len(), 1);
        assert!(back.dirty());
        // The next full save holds them; its journals go.
        let mut back = back;
        back.journal += 1;
        write_index(&ctx, &back).unwrap();
        drop_journals(&ctx, back.saved_journal, back.journal).unwrap();
        assert!(ctx.load_meta_records(&journal_name(0)).unwrap().is_empty());
        let again = read_index(&ctx, &root).unwrap().unwrap();
        assert!(again.has("b.jpg") && again.has("c.jpg"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn pictures_are_made_small_ahead_as_the_engine_would() {
        let big = image::RgbImage::from_fn(3000, 2000, |x, y| image::Rgb([(x % 256) as u8, (y % 256) as u8, 90]));
        let mut jpeg = Vec::new();
        image::DynamicImage::ImageRgb8(big).write_to(&mut std::io::Cursor::new(&mut jpeg), image::ImageFormat::Jpeg).unwrap();
        let small = shrunk_for_index(jpeg);
        let back = image::load_from_memory(&small).unwrap();
        assert_eq!((back.width(), back.height()), (1024, 683));
        assert!(small.starts_with(b"BM"));
        // Not a picture this side knows: it goes as it is.
        assert_eq!(shrunk_for_index(b"not a picture".to_vec()), b"not a picture".to_vec());
    }

    fn run(tag: bool) -> engine::IndexOptions {
        engine::IndexOptions { embed: true, tag, min_probability: 0.1, embedder: "siglip2".into(), tagger: if tag { "pixai".into() } else { String::new() }, parts: true, drawn_only: true }
    }

    #[test]
    fn the_anime_tagger_joins_the_index_when_it_is_downloaded() {
        let root = std::env::temp_dir().join(format!("ms-tagger-{}", std::process::id()));
        let stamp = tagindex::Stamp { s: 1, m: 2 };
        // Indexed without the tagger: pictures' vectors, no anime words.
        let mut ix = tagindex::Index::new(&root, "", "");
        models_for_run(&mut ix, &run(false)).unwrap();
        assert_eq!((ix.embedder.as_str(), ix.tagger.as_str()), ("siglip2", ""));
        ix.put("photo.jpg", Some(&[1.0, 0.0]), &[], None, None, stamp);
        // The tagger downloaded: the same index takes it on, what it has kept.
        models_for_run(&mut ix, &run(true)).unwrap();
        assert_eq!(ix.tagger, "pixai");
        ix.put("photo.jpg", Some(&[1.0, 0.0]), &[], Some(&[]), None, stamp);
        ix.put("page.png", Some(&[0.0, 1.0]), &[], Some(&[(7, 0.9)]), Some(&[0.6, 0.8]), stamp);
        assert!(ix.has("photo.jpg") && ix.auto["photo.jpg"].is_empty() && ix.auto["page.png"] == vec![(7, 0.9)]);
        // Removed again: runs go on without it, its words stay.
        models_for_run(&mut ix, &run(false)).unwrap();
        assert_eq!(ix.tagger, "pixai");
        // An index from models this version doesn't have takes nothing beside its own.
        let mut old = tagindex::Index::new(&root, "clip", "wd14");
        old.put("a.jpg", Some(&[1.0, 0.0]), &[], Some(&[(1, 0.5)]), None, stamp);
        assert!(models_for_run(&mut old, &run(true)).unwrap_err().contains("picture and word matcher"));
        let mut half = tagindex::Index::new(&root, "siglip2", "wd14");
        half.put("a.jpg", Some(&[1.0, 0.0]), &[], Some(&[(1, 0.5)]), None, stamp);
        assert!(models_for_run(&mut half, &run(false)).is_ok(), "pictures still join without its words");
        assert!(models_for_run(&mut half, &run(true)).unwrap_err().contains("anime tagger"));
    }

    #[test]
    fn what_an_earlier_version_left_of_a_remade_index_goes_as_it_loads() {
        let root = std::env::temp_dir().join(format!("ms-earlier-index-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let ctx = fsx::Ctx::new(&root, None);
        let tags = r#"{"version":1,"tags":{"a.jpg":["motives/cat"]}}"#;
        ctx.save_meta("tags", tags).unwrap();
        let stamp = tagindex::Stamp { s: 1, m: 2 };
        let mut ix = tagindex::Index::new(&root, "siglip2", "pixai");
        ix.put("a.jpg", Some(&[0.0, 1.0]), &[], Some(&[(7, 0.9)]), None, stamp);
        write_index(&ctx, &ix).unwrap();
        for name in ["tagindex-next", "tagindex-old"] {
            ctx.save_meta(name, "{}").unwrap();
        }
        for name in ["tagvectors-next", "tagvectors-old"] {
            ctx.save_meta_bytes(name, b"old vectors").unwrap();
        }
        let vs: VaultLock = RwLock::new(None);
        ensure_tag_index(&vs, &root).unwrap();
        let mut left: Vec<String> = fs::read_dir(&root).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        left.sort();
        assert_eq!(left, [".quire.tagindex.json", ".quire.tags.json", ".quire.tagvectors.bin"]);
        assert_eq!(tag_index_lock().as_ref().unwrap().auto["a.jpg"], vec![(7, 0.9)]);
        assert_eq!(ctx.load_meta("tags").unwrap().as_deref(), Some(tags));
        *tag_index_lock() = None;
        let _ = fs::remove_dir_all(&root);
    }
}

/// The index takes on a run's models: an empty one both, one without the anime tagger's words the
/// tagger when the run brings it (it is optional: downloaded later, it looks at what is indexed
/// already, into the same index). One made with a picture-and-word matcher this app doesn't have
/// can't take the run's pictures beside its own.
fn models_for_run(ix: &mut tagindex::Index, options: &engine::IndexOptions) -> Result<(), String> {
    if ix.is_empty() {
        ix.embedder = options.embedder.clone();
        ix.tagger = String::new();
    }
    if ix.embedder != options.embedder {
        return Err(format!("the tag index was made with a picture and word matcher this version of Quire doesn't have ({})", ix.embedder));
    }
    if options.tag && ix.tagger != options.tagger {
        if !ix.tagger.is_empty() {
            return Err(format!("the tag index has the words of an anime tagger this version of Quire doesn't have ({})", ix.tagger));
        }
        ix.tagger = options.tagger.clone();
        ix.mark_dirty();
    }
    Ok(())
}

/// Index items through the engine, one at a time, in the background: each one's result goes
/// back on `on_item` as it comes, so the app keeps what was done if the job is stopped.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn tags_index(
    app: tauri::AppHandle,
    vs: VS<'_>,
    root: String,
    items: Vec<MediaItem>,
    embed: bool,
    tag: bool,
    embedder: String,
    tagger: String,
    parts: bool,
    drawn_only: bool,
    paused: Option<bool>,
    on_progress: tauri::ipc::Channel<IndexProgress>,
    on_item: tauri::ipc::Channel<IndexedItem>,
) -> Result<usize, String> {
    let vs = vs.share();
    let options = engine::IndexOptions { embed, tag, min_probability: 0.1, embedder, tagger, parts, drawn_only };
    // The whole run on a blocking thread: it waits on the readers and the engine, and writes the
    // journal after every picture.
    blocking(move || index_items(&app, &vs, PathBuf::from(root), items, options, paused, on_progress, on_item)).await
}

#[allow(clippy::too_many_arguments)]
fn index_items(app: &tauri::AppHandle, vs: &VaultLock, rootp: PathBuf, items: Vec<MediaItem>, options: engine::IndexOptions, paused: Option<bool>, on_progress: tauri::ipc::Channel<IndexProgress>, on_item: tauri::ipc::Channel<IndexedItem>) -> Result<usize, String> {
    use std::sync::atomic::Ordering;
    let stop = app.state::<IndexState>();
    // One run at a time: one asked for while another goes (the page was reloaded) stops that one first.
    let asked = std::time::Instant::now();
    while stop.2.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).is_err() {
        stop.0.store(true, Ordering::SeqCst);
        if asked.elapsed() > std::time::Duration::from_secs(120) {
            return Err("the indexing run before this one didn't stop".into());
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    let _running = Running(&stop.2);
    stop.0.store(false, Ordering::SeqCst);
    // A paused run carried on after a restart starts held.
    stop.1.store(paused.unwrap_or(false), Ordering::SeqCst);
    with_tag_index(vs, &rootp, |ix| models_for_run(ix, &options))??;
    let total = items.len();
    // The next items are read and made small by `READERS` threads while the engine works on this one.
    let items = std::sync::Arc::new(items);
    let queues: Vec<_> = (0..READERS)
        .map(|w| {
            let (tx, rx) = std::sync::mpsc::sync_channel::<Prepared>(2);
            let (app, items, root) = (app.clone(), items.clone(), rootp.clone());
            std::thread::spawn(move || {
                let vs = app.state::<VaultState>();
                for item in items.iter().skip(w).step_by(READERS) {
                    if tx.send(prepare(&vs, &root, item)).is_err() {
                        break;
                    }
                }
            });
            std::sync::Arc::new(Mutex::new(rx))
        })
        .collect();
    let mut done = 0usize;
    for (i, item) in items.iter().enumerate() {
        // Paused: wait here, before the next picture; what is done is done.
        while stop.1.load(Ordering::Relaxed) && !stop.0.load(Ordering::Relaxed) {
            let _ = on_progress.send(IndexProgress { done: i, total, current: "paused".into(), key: Some(item.key.clone()) });
            std::thread::sleep(std::time::Duration::from_millis(200));
        }
        if stop.0.load(Ordering::Relaxed) {
            break;
        }
        let _ = on_progress.send(IndexProgress { done: i, total, current: item.name.clone(), key: Some(item.key.clone()) });
        let prepared = queues[i % READERS].lock().unwrap_or_else(|p| p.into_inner()).recv();
        let key = item.key.clone();
        let result = match prepared {
            Ok(Prepared { inputs: Ok(frames), video }) => index_frames(app, frames, video, &options),
            Ok(Prepared { inputs: Err(e), .. }) => Err(e),
            Err(_) => Err("the picture could not be read".into()),
        };
        let fatal = result.as_ref().err().is_some_and(|e| engine::out_of_reach(e));
        let sent = match result {
            Ok(r) => {
                // Kept here, and in the journal at once; the frontend gets the tagger's words, not the vectors.
                let stamp = tagindex::Stamp { s: item.size, m: item.modified };
                let put = |ix: &mut tagindex::Index| {
                    ix.put(&key, r.embedding.as_deref(), &r.parts, r.tags.as_deref(), r.anime.as_deref(), stamp);
                    (ix.put_change(&key), ix.journal)
                };
                // A change not journalled is lost if the app stops before the index is next saved: said, as
                // this picture's error, not dropped.
                let mut failed = None;
                if let Ok((Some(change), seq)) = with_tag_index(vs, &rootp, put) {
                    failed = journal(vs, &rootp, seq, &change).err();
                }
                let _ = flush_tag_index(vs, false);
                IndexedItem { key, embedding: None, tags: r.tags, error: failed }
            }
            Err(e) => IndexedItem { key, embedding: None, tags: None, error: Some(e) },
        };
        let _ = on_item.send(sent);
        done += 1;
        if fatal {
            break;
        }
    }
    // The readers stop as their queues go.
    drop(queues);
    let _ = flush_tag_index(vs, true);
    let _ = on_progress.send(IndexProgress { done, total, current: String::new(), key: None });
    Ok(done)
}

/// Threads reading ahead while the engine works: a large photo takes about as long to decode and
/// shrink as the models take on the GPU.
const READERS: usize = 2;

/// What the models are given at most: their own inputs are 256 and 448 px.
pub(crate) const INDEX_SIDE: u32 = 1024;

/// One item read and made ready for the engine.
struct Prepared {
    inputs: Result<Vec<Vec<u8>>, String>,
    video: bool,
}

/// An item's pictures as the engine wants them: a video's frames, a RAW's preview or the picture,
/// decoded, turned and shrunk here (`shrunk_for_index`).
fn prepare(vs: &VaultLock, root: &Path, item: &MediaItem) -> Prepared {
    // A PDF album's page: drawn from the PDF at the size the index looks at.
    if let Some((pdf, page)) = pdf::split_page(&item.primary) {
        let inputs = with_ctx_read(vs, root, |ctx| ctx.read_all(&pdf)).and_then(|bytes| pdf::render(&bytes, page, INDEX_SIDE)).and_then(|img| as_bmp(&img)).map(|b| vec![b]);
        return Prepared { inputs, video: false };
    }
    let p = PathBuf::from(&item.primary);
    let kind = media::classify(&p);
    let video = matches!(kind, Some(media::MediaKind::Video));
    if video {
        // ffmpeg reads the file, or the vault's video as it asks for it: never the whole of it here.
        let inputs = video_input(vs, root, &p).and_then(|input| video_frames(&input.arg, VIDEO_FRAMES));
        return Prepared { inputs, video };
    }
    let inputs = with_ctx_read(vs, root, |ctx| ctx.read_all(&p)).and_then(|bytes| match kind {
        Some(media::MediaKind::Raw) => Ok(vec![shrunk_for_index(preview::embedded_jpeg_bytes(&bytes)?)]),
        _ => Ok(vec![shrunk_for_index(bytes)]),
    });
    Prepared { inputs, video }
}

/// A picture decoded, turned the way its EXIF says and shrunk to `INDEX_SIDE`, as the engine would,
/// and sent as BMP (uncompressed: quick to write and to read). One that can't be decoded here goes as
/// it is: the engine may know its format.
fn shrunk_for_index(bytes: Vec<u8>) -> Vec<u8> {
    use image::ImageDecoder as _;
    let shrunk = || -> Option<Vec<u8>> {
        let mut decoder = image::ImageReader::new(std::io::Cursor::new(&bytes)).with_guessed_format().ok()?.into_decoder().ok()?;
        let orientation = decoder.orientation().ok();
        let mut img = image::DynamicImage::from_decoder(decoder).ok()?;
        if let Some(o) = orientation {
            img.apply_orientation(o);
        }
        if img.width().max(img.height()) > INDEX_SIDE {
            img = img.resize(INDEX_SIDE, INDEX_SIDE, image::imageops::FilterType::Triangle);
        }
        let mut out = Vec::new();
        image::DynamicImage::ImageRgb8(img.to_rgb8()).write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Bmp).ok()?;
        Some(out)
    };
    shrunk().unwrap_or(bytes)
}

/// A picture as BMP (uncompressed: quick to write and to read), for the engine.
pub(crate) fn as_bmp(img: &image::RgbImage) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    img.write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Bmp).map_err(|e| e.to_string())?;
    Ok(out)
}

/// Frames looked at in a video: the picture-and-word model sees all of them, the anime tagger
/// (slow) the middle ones.
const VIDEO_FRAMES: usize = 4;

/// What the models make of one item, from its picture or a video's frames.
struct ItemIndexed {
    embedding: Option<Vec<f32>>,
    /// Crops of a picture, or a video's frames.
    parts: Vec<Vec<f32>>,
    /// What the tagger saw (empty when it didn't look: a photo), when it was asked.
    tags: Option<Vec<(usize, f32)>>,
    anime: Option<Vec<f32>>,
}

/// A picture as it is; a video's frames pooled: the embedding their mean (unit length again) with each
/// frame kept as a part, the tags at their highest, the tagger's embedding the mean of what it saw.
fn index_frames(app: &tauri::AppHandle, frames: Vec<Vec<u8>>, video: bool, options: &engine::IndexOptions) -> Result<ItemIndexed, String> {
    let state = app.state::<engine::EngineState>();
    if !video {
        let frame = frames.into_iter().next().ok_or("nothing to read")?;
        let r = engine::index(app, &state, frame, options)?;
        return Ok(ItemIndexed { embedding: r.embedding, parts: r.parts, tags: options.tag.then(|| r.tags.unwrap_or_default()), anime: r.anime });
    }
    let n = frames.len();
    let mut emb: Option<Vec<f32>> = None;
    let mut parts = Vec::new();
    let mut tags: std::collections::HashMap<usize, f32> = std::collections::HashMap::new();
    let mut anime: Option<(Vec<f32>, usize)> = None;
    for (i, frame) in frames.into_iter().enumerate() {
        let middle = n < 3 || (i > 0 && i + 1 < n);
        let one = engine::IndexOptions { parts: false, tag: options.tag && middle, ..options.clone() };
        let r = engine::index(app, &state, frame, &one)?;
        if let Some(e) = r.embedding {
            let acc = emb.get_or_insert_with(|| vec![0.0; e.len()]);
            for (a, v) in acc.iter_mut().zip(&e) {
                *a += v / n as f32;
            }
            parts.push(e);
        }
        for (idx, p) in r.tags.unwrap_or_default() {
            let t = tags.entry(idx).or_insert(0.0);
            *t = t.max(p);
        }
        if let Some(a) = r.anime {
            let (acc, k) = anime.get_or_insert_with(|| (vec![0.0; a.len()], 0));
            acc.iter_mut().zip(&a).for_each(|(x, y)| *x += y);
            *k += 1;
        }
    }
    let unit = |mut v: Vec<f32>| {
        let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt().max(1e-6);
        v.iter_mut().for_each(|x| *x /= norm);
        v
    };
    let mut tags: Vec<(usize, f32)> = tags.into_iter().collect();
    tags.sort_by(|a, b| b.1.total_cmp(&a.1));
    Ok(ItemIndexed { embedding: emb.map(unit), parts, tags: options.tag.then_some(tags), anime: anime.map(|(a, _)| unit(a)) })
}

#[tauri::command]
pub(crate) fn tags_cancel(app: tauri::AppHandle) {
    app.state::<IndexState>().0.store(true, std::sync::atomic::Ordering::Relaxed);
}

#[tauri::command]
pub(crate) fn tags_pause(app: tauri::AppHandle, on: bool) {
    app.state::<IndexState>().1.store(on, std::sync::atomic::Ordering::Relaxed);
}

/// Words in the space of the picture-and-word model the folder's index was made with.
#[tauri::command]
pub(crate) async fn tags_embed_text(app: tauri::AppHandle, vs: VS<'_>, root: String, text: String) -> Result<Vec<f32>, String> {
    let vs = vs.share();
    blocking(move || {
        let embedder = with_tag_index(&vs, Path::new(&root), |ix| ix.embedder.clone())?;
        let embedder = if embedder.is_empty() { tagindex::FIRST_EMBEDDER.to_string() } else { embedder };
        engine::embed_text(&app, &app.state::<engine::EngineState>(), &text, &embedder)
    })
    .await
}

/// A tagger's tag names (the one the folder's index was made with), in the order of its numbers.
#[tauri::command]
pub(crate) async fn tags_tag_names(app: tauri::AppHandle, tagger: String) -> Result<serde_json::Value, String> {
    blocking(move || engine::tag_names(&app, &app.state::<engine::EngineState>(), &tagger)).await
}
