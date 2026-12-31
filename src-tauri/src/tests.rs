//! Tests that go across areas of the backend: importing (downloads and copies in), paths the commands
//! accept, scans and jobs, and the library's documents and vault kept safe.

use crate::fsx::{self, Ctx};
use crate::library::{self, Library, LibraryPlaces};
use crate::vault::{self, Vault};
use crate::{dupes, jobctl, media, staged, with_ctx, with_ctx_read, VaultLock};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::RwLock;

#[cfg(test)]
mod import_tests {
    use super::*;
    use crate::downloads::safe_file_name;
    use crate::importing::{copy_in, copy_plain, import_all, staged_fingerprint, ImportItem};

    #[test]
    fn names_from_a_platform_stay_file_names() {
        assert_eq!(safe_file_name("12345_1.png"), "12345_1.png");
        assert_eq!(safe_file_name("../../etc/passwd"), "_.._etc_passwd");
        assert_eq!(safe_file_name(".hidden"), "hidden");
        assert_eq!(safe_file_name("  "), "file");
        assert_eq!(safe_file_name(&"x".repeat(300)).len(), 120);
    }

    #[test]
    fn a_copied_file_keeps_its_time_and_takes_a_free_name() {
        let dir = std::env::temp_dir().join(format!("ms-import-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let (from, lib) = (dir.join("card"), dir.join("lib"));
        let to = lib.join("Private/2026/2026-10-28");
        std::fs::create_dir_all(&from).unwrap();
        let src = from.join("IMG_0001.JPG");
        std::fs::write(&src, b"picture").unwrap();
        let then = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_600_000_000);
        std::fs::File::options().write(true).open(&src).unwrap().set_modified(then).unwrap();
        let vs: VaultLock = RwLock::new(None);
        let (a, _) = copy_in(&vs, &lib, &src, &to, &[], None).unwrap();
        assert_eq!(a, to.join("IMG_0001.JPG"));
        assert_eq!(std::fs::metadata(&a).unwrap().modified().unwrap(), then);
        // The same name again: beside it, not over it.
        let (b, _) = copy_in(&vs, &lib, &src, &to, &[], None).unwrap();
        assert_ne!(a, b);
        assert!(b.file_name().unwrap().to_string_lossy().starts_with("IMG_0001"));
        assert_eq!(std::fs::read(&b).unwrap(), b"picture");
        assert!(src.is_file());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_raw_and_its_jpeg_come_in_under_one_name_and_a_failed_copy_leaves_nothing() {
        let dir = std::env::temp_dir().join(format!("ms-import-group-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let (card, lib) = (dir.join("card"), dir.join("lib"));
        let to = lib.join("Day");
        std::fs::create_dir_all(&card).unwrap();
        std::fs::create_dir_all(&to).unwrap();
        // Only the RAW's name is taken in the folder: the JPEG still moves on with it.
        std::fs::write(to.join("IMG_0002.CR2"), b"another").unwrap();
        let items: Vec<ImportItem> = ["IMG_0002.JPG", "IMG_0002.CR2"]
            .iter()
            .map(|n| {
                std::fs::write(card.join(n), n.as_bytes()).unwrap();
                ImportItem { src: card.join(n).to_string_lossy().into_owned(), dest: to.to_string_lossy().into_owned() }
            })
            .collect();
        let vs: VaultLock = RwLock::new(None);
        let out = import_all(&vs, lib.clone(), items, None, tauri::ipc::Channel::new(|_| Ok(()))).unwrap();
        let names: Vec<String> = out.iter().map(|p| Path::new(p.as_deref().unwrap()).file_name().unwrap().to_string_lossy().into_owned()).collect();
        assert_eq!(names, ["IMG_0002 (1).JPG", "IMG_0002 (1).CR2"]);
        assert_eq!(std::fs::read(to.join("IMG_0002.CR2")).unwrap(), b"another");

        // A download that can't be read through: no half of it is left behind.
        let staging = staged::test_dir("import-broken");
        let broken = staging.join("002.jpg");
        std::fs::write(&broken, b"junk").unwrap();
        assert!(copy_plain(&broken, &to.join("002.jpg")).is_err());
        assert!(!to.join("002.jpg").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_download_goes_into_the_library_from_its_key_never_in_the_clear() {
        let staging = staged::test_dir("import");
        let src = staging.join("0/001.jpg");
        std::fs::create_dir_all(src.parent().unwrap()).unwrap();
        let mut w = staged::Writer::create(&src).unwrap();
        std::io::Write::write_all(&mut w, b"SECRET-PICTURE from a platform").unwrap();
        w.finish().unwrap();
        let lib = std::env::temp_dir().join(format!("ms-import-staged-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&lib);
        std::fs::create_dir_all(&lib).unwrap();
        // A plain library: the picture as it was, and the same fingerprint as the file once in.
        let vs: VaultLock = RwLock::new(None);
        let (plain, _) = copy_in(&vs, &lib, &src, &lib.join("Plain"), &[], None).unwrap();
        assert_eq!(std::fs::read(&plain).unwrap(), b"SECRET-PICTURE from a platform");
        assert_eq!(staged_fingerprint(&src).unwrap(), dupes::file_fingerprint(&plain).unwrap());
        // A vault: in it, and nowhere on the drive in the clear.
        let vault_root = lib.join("vaulted");
        std::fs::create_dir_all(&vault_root).unwrap();
        let vs: VaultLock = RwLock::new(Some(Vault::create(&vault_root, "passphrase-123").unwrap()));
        let (at, _) = copy_in(&vs, &vault_root, &src, &vault_root.join("Private"), &[], None).unwrap();
        let g = vs.read().unwrap();
        let v = g.as_ref().unwrap();
        let e = v.entry_by_rel(&media::rel_key(&vault_root, &at)).unwrap();
        assert_eq!(v.read_all(&e.id).unwrap(), b"SECRET-PICTURE from a platform");
        let on_disk: Vec<u8> = walkdir::WalkDir::new(&vault_root).into_iter().chain(walkdir::WalkDir::new(&staging)).filter_map(Result::ok).filter(|e| e.file_type().is_file()).flat_map(|e| std::fs::read(e.path()).unwrap()).collect();
        assert!(!on_disk.windows(14).any(|x| x == b"SECRET-PICTURE"));
        drop(g);
        let _ = std::fs::remove_dir_all(&lib);
    }
}

#[cfg(test)]
mod path_tests {
    use super::*;
    use crate::editing::write_places;
    use crate::faces::key_under;
    use crate::files::{move_paths, plain_name, rename_entry};
    use crate::vaultcmds::export;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("quire-paths-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn put(p: &Path, bytes: &[u8]) {
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, bytes).unwrap();
    }

    #[test]
    fn files_move_only_within_the_library_and_the_places_it_keeps() {
        let base = tmp("move");
        let (root, sorted) = (base.join("lib"), base.join("Sorted"));
        put(&root.join("a.jpg"), b"a");
        put(&root.join("b.jpg"), b"b");
        put(&root.join(".vault/index.enc"), b"v");
        put(&base.join("outside.jpg"), b"o");
        std::fs::create_dir_all(root.join("Dest")).unwrap();
        std::fs::create_dir_all(&sorted).unwrap();
        let s = |p: &Path| p.to_string_lossy().into_owned();
        let vs: VaultLock = RwLock::new(None);
        let r = s(&root);
        // From outside, to outside, the library itself, its vault: refused, and nothing moves.
        for (paths, dest) in [
            (vec![format!("{r}/../outside.jpg")], format!("{r}/Dest")),
            (vec![s(&base.join("outside.jpg"))], format!("{r}/Dest")),
            (vec![format!("{r}/a.jpg")], format!("{r}/../Elsewhere")),
            (vec![format!("{r}/a.jpg")], s(&sorted)),
            (vec![r.clone()], format!("{r}/Dest")),
            (vec![format!("{r}/.vault")], format!("{r}/Dest")),
            (vec![format!("{r}/a.jpg"), format!("{r}/Dest/../../outside.jpg")], format!("{r}/Dest")),
        ] {
            assert!(move_paths(&vs, &root, &paths, &dest, &jobctl::none(), |_, _, _| {}).is_err(), "{paths:?} -> {dest}");
        }
        assert!(root.join("a.jpg").is_file() && base.join("outside.jpg").is_file() && root.join(".vault/index.enc").is_file());
        assert!(!base.join("Elsewhere").exists());
        // Inside it: moved, as given back with `..` taken out.
        // Stopped before it began: nothing moved, and that is what it says.
        let stopped = jobctl::register("move-paths-test", None, None);
        jobctl::stop("move-paths-test");
        assert!(move_paths(&vs, &root, &[format!("{r}/a.jpg")], "Dest", &stopped.ctl, |_, _, _| {}).unwrap().is_empty());
        assert!(root.join("a.jpg").is_file());
        assert_eq!(move_paths(&vs, &root, &[format!("{r}/x/../a.jpg")], "Dest", &jobctl::none(), |_, _, _| {}).unwrap(), [s(&root.join("Dest").join("a.jpg"))]);
        // A sort target the library keeps outside it: once the library names it, moved there.
        let mut lib = Library::default();
        lib.targets.push(library::Target { id: "s".into(), name: "Sorted".into(), path: s(&sorted), hotkey: "1".into(), bucket: false });
        library::remember_places(&root, &lib.places());
        assert_eq!(move_paths(&vs, &root, &[format!("{r}/b.jpg")], &s(&sorted), &jobctl::none(), |_, _, _| {}).unwrap(), [s(&sorted.join("b.jpg"))]);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_pictures_files_move_together_onto_names_alike() {
        let root = tmp("pairs");
        for f in ["a.JPG", "a.CR2", "a.xmp", "b.txt", "Dest/a.JPG"] {
            put(&root.join(f), f.as_bytes());
        }
        let s = |p: &Path| p.to_string_lossy().into_owned();
        let vs: VaultLock = RwLock::new(None);
        let mut said = vec![];
        // The JPEG and the RAW given apart, a text file between them: the picture's files go as one,
        // all with the name free for each ("a (1)", as the JPEG's is taken), told in the order given.
        let out = move_paths(&vs, &root, &[s(&root.join("a.JPG")), s(&root.join("b.txt")), s(&root.join("a.CR2")), s(&root.join("a.xmp"))], "Dest", &jobctl::none(), |done, total, _| said.push((done, total))).unwrap();
        let d = root.join("Dest");
        assert_eq!(out, [s(&d.join("a (1).JPG")), s(&d.join("b.txt")), s(&d.join("a (1).CR2")), s(&d.join("a (1).xmp"))]);
        assert_eq!(std::fs::read(d.join("a (1).CR2")).unwrap(), b"a.CR2");
        assert_eq!(said, [(3, 4), (4, 4)]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_decrypted_copy_goes_below_the_folder_picked_and_beside_what_is_there() {
        let base = tmp("export");
        let (root, dest) = (base.join("lib"), base.join("out"));
        put(&root.join("Trip/a.jpg"), b"new");
        put(&dest.join("Trip/a.jpg"), b"there before");
        put(&base.join("secret.txt"), b"not the library's");
        let vs: VaultLock = RwLock::new(None);
        let r = root.to_string_lossy().into_owned();
        let none = || tauri::ipc::Channel::new(|_| Ok(()));
        // A path out of the library, or the library itself: nothing comes out at all.
        for bad in [format!("{r}/../secret.txt"), format!("{r}/Trip/../../secret.txt"), base.join("secret.txt").to_string_lossy().into_owned(), r.clone()] {
            assert!(export(&vs, root.clone(), vec![format!("{r}/Trip/a.jpg"), bad.clone()], dest.clone(), None, none()).is_err(), "{bad}");
        }
        assert!(!dest.join("secret.txt").exists() && !base.join("secret.txt (1).txt").exists());
        assert_eq!(std::fs::read_dir(dest.join("Trip")).unwrap().count(), 1);
        // Beside the file of the same name, never over it.
        assert_eq!(export(&vs, root.clone(), vec![format!("{r}/Trip/./a.jpg")], dest.clone(), None, none()).unwrap(), 1);
        assert_eq!(std::fs::read(dest.join("Trip/a.jpg")).unwrap(), b"there before");
        assert_eq!(std::fs::read(dest.join("Trip/a (1).jpg")).unwrap(), b"new");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_plugin_writes_only_inside_the_library_from_a_picture_in_it() {
        let root = Path::new("/Volumes/Write Card");
        assert_eq!(write_places(root, "Trip", None).unwrap(), (root.join("Trip"), None));
        assert_eq!(write_places(root, "/Volumes/Write Card/Trip/./x/..", Some("/Volumes/Write Card/Trip/a.jpg")).unwrap(), (root.join("Trip"), Some(root.join("Trip/a.jpg"))));
        for dir in ["..", "../Other", "Trip/../../Other", "/Users/someone", "/Volumes/Write Cardigan"] {
            assert!(write_places(root, dir, None).is_err(), "{dir}");
        }
        assert!(write_places(root, "Trip", Some("/Volumes/Write Card/../Other/a.jpg")).is_err());
    }

    #[test]
    fn names_given_in_files_are_plain_and_shown() {
        assert_eq!(plain_name("  Trip 2026 ").unwrap(), "Trip 2026");
        for bad in ["", "  ", "a/b", "a\\b", ".hidden", "..", ".", " .x"] {
            assert!(plain_name(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn a_rename_that_only_changes_letter_case_goes_through() {
        let root = tmp("case");
        put(&root.join("trip/a.jpg"), b"a");
        put(&root.join("trip/b.jpg"), b"b");
        let mut ctx = Ctx::new(&root, None);
        let names = |dir: &Path| {
            let mut n: Vec<String> = std::fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
            n.sort();
            n
        };
        // Another file's name: refused, both kept.
        assert!(rename_entry(&mut ctx, &root, &root.join("trip/a.jpg"), "b.jpg").unwrap_err().contains("already exists"));
        // Only the case: renamed, on a drive that tells case apart or not.
        assert_eq!(rename_entry(&mut ctx, &root, &root.join("trip/a.jpg"), "A.jpg").unwrap(), root.join("trip/A.jpg"));
        assert_eq!(names(&root.join("trip")), ["A.jpg", "b.jpg"]);
        assert_eq!(rename_entry(&mut ctx, &root, &root.join("trip"), "Trip").unwrap(), root.join("Trip"));
        assert_eq!(names(&root), ["Trip"]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn faces_are_forgotten_by_picture_or_folder_never_by_the_start_of_a_name() {
        for (key, gone, under) in [
            ("Trips/a.jpg", "Trips/", true),
            ("Trips/a.jpg", "Trips", true),
            ("Trips/x/a.jpg", "Trips", true),
            ("Trips", "Trips", true),
            ("Trips2/a.jpg", "Trips", false),
            ("Trips2/a.jpg", "Trips/", false),
            ("a.jpg.xmp", "a.jpg", false),
            ("a.jpg", "a.jpg", true),
            ("a.jpg", "", false),
            ("a.jpg", "/", false),
        ] {
            assert_eq!(key_under(key, gone), under, "{key} under {gone}");
        }
    }
}

#[cfg(test)]
mod unread_tests {
    use super::*;
    use crate::jobs::in_batches;
    use crate::scan::pdfs_in_library;
    #[cfg(unix)]
    use crate::library::resolve;
    #[cfg(unix)]
    use crate::listing;
    #[cfg(unix)]
    use crate::scan::{note_unread, scan_unread};

    #[test]
    fn every_pdf_of_the_library_is_found_and_none_in_its_trash() {
        let base = std::env::temp_dir().join(format!("ms-pdfs-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let root = base.join("lib");
        for p in ["lib/Comics/a.pdf", "lib/_deleted/gone.pdf", "lib/.hidden/no.pdf", "lib/Pics/x.jpg", "Out/b.PDF"] {
            fs::create_dir_all(base.join(p).parent().unwrap()).unwrap();
            fs::write(base.join(p), b"%PDF").unwrap();
        }
        let places: LibraryPlaces = serde_json::from_value(serde_json::json!({ "albumRoots": [base.join("Out")] })).unwrap();
        let mut found: Vec<(String, u64)> = pdfs_in_library(&RwLock::new(None), &root, &places).into_iter().map(|p| (p.key, p.size)).collect();
        found.sort();
        assert_eq!(found, [(base.join("Out").join("b.PDF").to_string_lossy().into_owned(), 4), ("Comics/a.pdf".to_string(), 4)]);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn a_job_in_batches_ends_at_its_stop_with_what_it_did() {
        let vs: VaultLock = RwLock::new(None);
        let job = jobctl::register("batches-test", None, None);
        let (mut seen, mut batches) = (vec![], vec![]);
        let done = in_batches(&vs, Path::new("/nowhere"), &job.ctl, &[1, 2, 3, 4], |_, n| {
            seen.push(*n);
            if *n == 2 {
                jobctl::stop("batches-test");
            }
            Ok(())
        }, |done| batches.push(done));
        assert_eq!(done, Ok(2));
        assert_eq!(seen, [1, 2]);
        assert_eq!(batches, [2], "the batch it stopped in is said too");
        // A step that fails ends it with that.
        assert!(in_batches(&vs, Path::new("/nowhere"), &jobctl::none(), &[1], |_, _| Err("no".into()), |_| {}).is_err());
    }

    #[test]
    fn a_job_in_batches_says_how_far_it_has_got_as_each_batch_ends() {
        let vs: VaultLock = RwLock::new(None);
        let job = jobctl::register("batches-said-test", None, None);
        let mut said = vec![];
        // Paused at the second: that batch ends there, is said, and the next goes on once resumed.
        let done = in_batches(&vs, Path::new("/nowhere"), &job.ctl, &[1, 2, 3, 4], |_, n| {
            if *n == 2 {
                jobctl::pause("batches-said-test", true);
            }
            Ok(())
        }, |done| {
            said.push(done);
            jobctl::pause("batches-said-test", false);
        });
        assert_eq!(done, Ok(4));
        assert_eq!(said, [2, 4]);
    }

    #[cfg(unix)]
    #[test]
    fn a_full_scan_says_which_folders_it_couldnt_read_or_reach() {
        use std::os::unix::fs::PermissionsExt;
        let base = std::env::temp_dir().join(format!("ms-unread-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let root = base.join("lib");
        fs::create_dir_all(root.join("Pics/Shut")).unwrap();
        fs::write(root.join("Pics/a.jpg"), b"x").unwrap();
        fs::write(root.join("Pics/Shut/b.jpg"), b"x").unwrap();
        fs::set_permissions(root.join("Pics/Shut"), fs::Permissions::from_mode(0o000)).unwrap();
        let places: LibraryPlaces = serde_json::from_value(serde_json::json!({ "targets": [{ "id": "t", "name": "Out", "path": base.join("Unplugged/Sorted"), "hotkey": "1" }] })).unwrap();
        let vs: VaultLock = RwLock::new(None);
        let r = root.to_string_lossy().into_owned();
        // As `scan_all` does, without the window's state.
        let (items, mut unread) = listing::noting(|| with_ctx_read(&vs, &root, |ctx| ctx.scan(&root, &[places.trash_path(&root)])));
        unread.extend(places.targets.iter().map(|t| resolve(&root, &t.path)).filter(|d| !d.starts_with(&root) && !d.is_dir()));
        note_unread(&root, &unread);
        fs::set_permissions(root.join("Pics/Shut"), fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(scan_unread(r.clone()), vec![base.join("Unplugged/Sorted").to_string_lossy().into_owned(), "Pics/Shut".to_string()]);
        // A scan that didn't get through: the whole library.
        note_unread(&root, std::slice::from_ref(&root));
        assert_eq!(scan_unread(r), [""]);
        let _ = fs::remove_dir_all(&base);
    }
}

#[cfg(test)]
mod document_safety_tests {
    use super::*;
    use crate::documents::{load_json, read_library, save_json, stats_docs, stats_log, write_library, STATS, STATS_OPEN};
    use crate::files::restore;
    use crate::tagging::{read_tags, tag_index_lock};
    use crate::unlocks::{By, What};
    use crate::vaultcmds::{back_from_idle, catch_up, change_passphrase, free_place, new_recovery_code, open_goes_idle, remove_vault, settle, unlocked, Encrypted, Proof, VaultJob};

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("ms-docsafety-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn nothing_is_written_in_the_clear_beside_a_locked_vault() {
        let root = tmp("locked");
        drop(Vault::create(&root, "a long enough passphrase").unwrap());
        // As a save still waiting when the vault was locked, or a job still running, would try.
        let vs: VaultLock = RwLock::new(None);
        let library = Library::default();
        assert_eq!(with_ctx(&vs, &root, |ctx| ctx.save_meta("history", "{}")).unwrap_err(), fsx::LOCKED);
        assert!(with_ctx(&vs, &root, |ctx| ctx.save_meta_bytes("tagvectors", &[1])).is_err());
        assert!(with_ctx(&vs, &root, |ctx| ctx.append_meta_record("tagjournal.1", b"x")).is_err());
        assert!(with_ctx(&vs, &root, |ctx| ctx.save_blob("sticker-a1.png", b"x")).is_err());
        assert!(with_ctx(&vs, &root, |ctx| if ctx.vault.is_some() { Ok(()) } else { ctx.not_beside_a_locked_vault().and_then(|_| library.save(&root)) }).is_err());
        let clear: Vec<String> = fs::read_dir(&root).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n != vault::VAULT_DIR).collect();
        assert!(clear.is_empty(), "written in the clear: {clear:?}");
        assert!(with_ctx(&vs, &root, |ctx| ctx.make_dir(&root.join("Album"))).is_err() && !root.join("Album").exists());

        // Nor is anything in the clear beside it read for the library's (an earlier version's leftover,
        // say): a screen would start from it and save it into the vault once it opens.
        fs::write(root.join(".quire.tags.json"), br#"{"tags":["old"]}"#).unwrap();
        fs::write(root.join(library::LIBRARY_FILE), br#"{"version":1}"#).unwrap();
        assert_eq!(with_ctx_read(&vs, &root, |ctx| ctx.load_meta("tags")).unwrap_err(), fsx::LOCKED);
        assert_eq!(with_ctx_read(&vs, &root, |ctx| ctx.load_meta_bytes("tagvectors")).unwrap_err(), fsx::LOCKED);
        assert_eq!(with_ctx_read(&vs, &root, |ctx| ctx.load_meta_records("tagjournal.1")).unwrap_err(), fsx::LOCKED);
        assert_eq!(with_ctx_read(&vs, &root, |ctx| ctx.load_blob("sticker-a1.png")).unwrap_err(), fsx::LOCKED);
        assert_eq!(read_library(&vs, &root).unwrap_err(), fsx::LOCKED);
        let r = root.to_string_lossy().into_owned();
        assert!(load_json(&vs, &r, "tags").is_err());
        // Opened: the screen that couldn't read waits for a read before it saves.
        *vs.write().unwrap() = Some(Vault::unlock(&root, "a long enough passphrase").unwrap());
        assert!(save_json(&vs, &r, "tags", &serde_json::json!({ "tags": [] })).is_err());
        assert_eq!(load_json(&vs, &r, "tags").unwrap(), serde_json::Value::Null);
        save_json(&vs, &r, "tags", &serde_json::json!({ "tags": ["new"] })).unwrap();
        assert_eq!(fs::read(root.join(".quire.tags.json")).unwrap(), br#"{"tags":["old"]}"#, "left as it was");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_document_a_newer_quire_made_is_neither_read_nor_saved_over() {
        let root = tmp("newer");
        let vs: VaultLock = RwLock::new(None);
        let r = root.to_string_lossy().into_owned();
        let newer = br#"{"version":2,"blocks":[1],"more":"from a newer build"}"#;
        fs::write(root.join(".quire.home.json"), newer).unwrap();
        assert!(load_json(&vs, &r, "home").unwrap_err().contains("newer Quire"));
        assert!(save_json(&vs, &r, "home", &serde_json::json!({ "blocks": [] })).is_err());
        assert_eq!(fs::read(root.join(".quire.home.json")).unwrap(), newer);
        // The library file too.
        fs::write(root.join(library::LIBRARY_FILE), br#"{"version":2}"#).unwrap();
        assert!(read_library(&vs, &root).unwrap_err().contains("newer Quire"));
        assert!(write_library(&vs, &root, &Library::default()).is_err());
        assert_eq!(fs::read(root.join(library::LIBRARY_FILE)).unwrap(), br#"{"version":2}"#);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn the_tags_read_even_when_the_tag_index_wont() {
        let root = tmp("tags-index");
        let vs: VaultLock = RwLock::new(None);
        fs::write(root.join(".quire.tags.json"), br#"{"tags":["sky"]}"#).unwrap();
        fs::write(root.join(".quire.tagindex.json"), b"{ cut short").unwrap();
        let r = root.to_string_lossy().into_owned();
        assert_eq!(read_tags(&vs, &r).unwrap(), serde_json::json!({ "tags": ["sky"] }));
        assert_eq!(fs::read(root.join(".quire.tagindex.broken")).unwrap(), b"{ cut short", "kept aside");
        let mut g = tag_index_lock();
        if g.as_ref().is_some_and(|i| i.root == root) {
            *g = None;
        }
        drop(g);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_library_opened_on_another_device_meanwhile_isnt_saved_over() {
        let root = tmp("session");
        let ctx = Ctx::new(&root, None);
        ctx.session_begin().unwrap();
        ctx.save_meta("home", "{}").unwrap();
        // Another device opened it and left its own mark.
        fs::write(root.join(".quire.session.json"), br#"{"token":"another device"}"#).unwrap();
        assert_eq!(ctx.session_begin().unwrap_err(), fsx::CHANGED_ELSEWHERE);
        assert_eq!(ctx.save_meta("home", r#"{"blocks":[]}"#).unwrap_err(), fsx::CHANGED_ELSEWHERE);
        assert_eq!(fs::read(root.join(".quire.home.json")).unwrap(), b"{}");
        fsx::session_end();
        // A library this copy left no mark on (as 1.0.0 opens them) saves as before.
        ctx.save_meta("home", r#"{"blocks":[]}"#).unwrap();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn undo_skips_what_is_back_already_and_takes_back_a_half_done_restore() {
        let root = tmp("restore");
        let trash = root.join("_deleted");
        fs::create_dir_all(&trash).unwrap();
        let mut ctx = Ctx::new(&root, None);
        let s = |p: &Path| p.to_string_lossy().into_owned();
        // a.jpg is back already (an Undo that went half way); b.jpg is still in the trash.
        fs::write(root.join("a.jpg"), b"a").unwrap();
        fs::write(trash.join("b.jpg"), b"b").unwrap();
        restore(&mut ctx, &root, &[(s(&root.join("a.jpg")), s(&trash.join("a.jpg"))), (s(&root.join("b.jpg")), s(&trash.join("b.jpg")))]).unwrap();
        assert!(root.join("a.jpg").is_file() && root.join("b.jpg").is_file() && !trash.join("b.jpg").exists());
        // c.jpg can go back, d.jpg can't (one has its place): c goes back to the trash too.
        fs::write(trash.join("c.jpg"), b"c").unwrap();
        fs::write(trash.join("d.jpg"), b"d").unwrap();
        fs::write(root.join("d.jpg"), b"another d").unwrap();
        assert!(restore(&mut ctx, &root, &[(s(&root.join("c.jpg")), s(&trash.join("c.jpg"))), (s(&root.join("d.jpg")), s(&trash.join("d.jpg")))]).is_err());
        assert!(trash.join("c.jpg").is_file() && !root.join("c.jpg").exists());
        assert_eq!(fs::read(root.join("d.jpg")).unwrap(), b"another d");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn an_original_goes_only_once_its_encrypted_copy_is_there() {
        let root = tmp("settle");
        let vs: VaultLock = RwLock::new(Some(Vault::create(&root, "a long enough passphrase").unwrap()));
        let mut batch = vec![];
        for name in ["kept.jpg", "lost.jpg", "changed.jpg", "moved.jpg"] {
            let path = root.join(name);
            fs::write(&path, name.as_bytes()).unwrap();
            let stamp = crate::vaultcmds::stamp_of(&path);
            let g = vs.read().unwrap();
            let v = g.as_ref().unwrap();
            let sealed = v.seal(&path).unwrap();
            batch.push(Encrypted { sealed, rel: name.into(), path, size: 8, stamp });
        }
        // Swept away before it was named (the vault opened a second time, say).
        let lost = batch[1].sealed.id().to_string();
        fs::remove_file(vs.read().unwrap().as_ref().unwrap().object_path(&lost)).unwrap();
        // Written to, or moved, after it was read: it stays, and what was encrypted of it goes.
        fs::write(root.join("changed.jpg"), b"longer than it was").unwrap();
        fs::rename(root.join("moved.jpg"), root.join("elsewhere.jpg")).unwrap();
        let mut left = Vec::new();
        let e = settle(&vs, &root, &mut batch, &mut left).unwrap_err();
        assert_eq!(left, ["changed.jpg", "moved.jpg"]);
        assert!(root.join("changed.jpg").is_file() && root.join("elsewhere.jpg").is_file());
        assert_eq!(vs.read().unwrap().as_ref().unwrap().entries().len(), 1);
        assert!(e.contains("went missing"), "{e}");
        assert!(!root.join("kept.jpg").exists() && root.join("lost.jpg").is_file(), "only the original whose copy is there goes");
        let g = vs.read().unwrap();
        let v = g.as_ref().unwrap();
        assert!(v.entry_by_rel("kept.jpg").is_some() && v.entry_by_rel("lost.jpg").is_none());
        drop(g);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn the_vaults_keys_and_removal_wait_for_its_jobs() {
        let root = tmp("vault-jobs");
        let pass = "a long enough passphrase";
        let vs: VaultLock = RwLock::new(Some(Vault::create(&root, pass).unwrap()));
        let pending = {
            let g = vs.read().unwrap();
            let v = g.as_ref().unwrap();
            let s = v.keys().seal_stream(&mut &b"waiting"[..], 1).unwrap();
            v.object_path(s.id())
        };
        let encrypting = VaultJob::Encrypt.start(&root).unwrap();
        assert!(new_recovery_code(&vs, Proof::Passphrase(pass.into())).unwrap_err().contains("Encrypting is still running"));
        assert!(remove_vault(&vs, root.clone(), None, tauri::ipc::Channel::new(|_| Ok(()))).unwrap_err().contains("Encrypting is still running"));
        assert!(VaultJob::Encrypt.start(&root).is_err());
        drop(encrypting);
        // Checked against the header: the object Encrypt hasn't named yet stays.
        assert!(new_recovery_code(&vs, Proof::Passphrase("not the passphrase".into())).is_err());
        new_recovery_code(&vs, Proof::Passphrase(pass.into())).unwrap();
        assert!(pending.is_file());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_new_passphrase_or_code_takes_the_old_passphrase_or_the_recovery_code() {
        let root = tmp("vault-proof");
        let pass = "a long enough passphrase";
        let v = Vault::create(&root, pass).unwrap();
        let code = v.set_recovery_code().unwrap();
        let vs: VaultLock = RwLock::new(Some(v));
        let log = || vs.read().unwrap().as_ref().map(crate::unlocks::read).unwrap();
        // Nothing changes on a wrong proof, nor before the new passphrase is long enough.
        assert!(change_passphrase(&vs, Proof::Passphrase("not the passphrase".into()), "second passphrase").is_err());
        assert!(change_passphrase(&vs, Proof::Recovery("AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GGGG-HHHH".into()), "second passphrase").is_err());
        assert!(change_passphrase(&vs, Proof::Passphrase(pass.into()), "short").is_err());
        assert!(log().is_empty());
        // The recovery code, while the vault is open: the forgotten passphrase isn't needed.
        change_passphrase(&vs, Proof::Recovery(code.clone()), "second passphrase").unwrap();
        assert!(Vault::unlock(&root, pass).is_err() && Vault::unlock(&root, "second passphrase").is_ok());
        // Without a recovery unlock first, no new passphrase on the say-so of the screen alone.
        assert!(change_passphrase(&vs, Proof::Recovered, "third passphrase").is_err());
        unlocked(&vs, &root, By::Recovery);
        // A recovery unlock stands in for a new passphrase alone, not a new code.
        assert!(new_recovery_code(&vs, Proof::Recovered).is_err());
        change_passphrase(&vs, Proof::Recovered, "third passphrase").unwrap();
        assert!(change_passphrase(&vs, Proof::Recovered, "fourth passphrase").is_err(), "once only");
        // No key kept on this device (and none ever on Windows or Linux): no change on its say-so.
        assert!(change_passphrase(&vs, Proof::Device, "fourth passphrase").is_err());
        // A new code from the old one: the old stops working.
        let fresh = new_recovery_code(&vs, Proof::Recovery(code.clone())).unwrap();
        assert!(Vault::unlock_with_recovery(&root, &code).is_err() && Vault::unlock_with_recovery(&root, &fresh).is_ok());
        let seen: Vec<_> = log().iter().map(|e| (e.what, e.by)).collect();
        assert_eq!(seen, [(What::RecoveryCode, By::Recovery), (What::Passphrase, By::Recovery), (What::Unlock, By::Recovery), (What::Passphrase, By::Recovery)]);
        let _ = fs::remove_dir_all(&root);
    }

    // One test for all of it: what is idle is the whole app's, and tests run beside each other.
    #[test]
    fn an_idle_vault_works_on_and_opens_only_to_its_owner() {
        use crate::idle;
        let root = tmp("vault-idle");
        let pass = "a long enough passphrase";
        let v = Vault::create(&root, pass).unwrap();
        let code = v.set_recovery_code().unwrap();
        let vs: VaultLock = RwLock::new(Some(v));
        assert!(idle::may("main", "vault_export") && idle::may("board-1", "scrapbook_load") && !idle::shut_out("board-1"));
        assert!(!back_from_idle(&vs, &root, |_| panic!("not idle")).unwrap(), "unlocked as any other");

        unlocked(&vs, &root, By::Recovery);
        open_goes_idle(&vs).unwrap();
        assert!(change_passphrase(&vs, Proof::Recovered, "second passphrase").is_err(), "a recovery unlock before it no longer counts");
        // The page that went idle works on, but takes nothing out; a board's window gets nothing.
        assert!(idle::may("main", "import_files") && idle::may("main", "save_library") && !idle::shut_out("main") && !idle::hidden(&root));
        assert!(!idle::may("main", "vault_export") && !idle::may("main", "vault_change_passphrase"));
        assert!(!idle::may("board-1", "scrapbook_load") && !idle::may("board-1", "vault_status") && idle::shut_out("board-1"));

        // What runs goes on writing into the vault, an Encrypt too, and through it all it opens again.
        let encrypting = VaultJob::Encrypt.start(&root).unwrap();
        with_ctx(&vs, &root, |ctx| ctx.save_meta("tags", "{}")).unwrap();
        assert!(back_from_idle(&vs, &root, |v| v.check_passphrase("not the passphrase", crate::vault::WRONG_PASSPHRASE)).is_err());
        assert!(idle::is(&root), "a wrong passphrase leaves it idle");
        assert!(back_from_idle(&vs, &root, |v| v.check_recovery_code(&code, crate::vault::WRONG_CODE)).unwrap());
        assert!(!idle::is(&root) && idle::may("main", "vault_export"));
        drop(encrypting);

        // The page loaded again: locked to it, but for unlocking and what runs.
        open_goes_idle(&vs).unwrap();
        idle::page_loads();
        assert!(idle::hidden(&root) && idle::shut_out("main"));
        assert!(!idle::may("main", "load_library") && !idle::may("main", "scan_all") && !idle::may("main", "vault_unlocks"));
        assert!(idle::may("main", "vault_status") && idle::may("main", "vault_unlock") && idle::may("main", "job_list"));
        assert!(back_from_idle(&vs, &tmp("vault-idle-other"), |_| Ok(())).is_err(), "no other vault takes its place");
        assert!(back_from_idle(&vs, &root, |v| v.check_passphrase(pass, crate::vault::WRONG_PASSPHRASE)).unwrap());
        assert!(idle::may("main", "load_library") && !idle::hidden(&root));

        // Locked while idle (what ran is done): unlocked as any other after.
        open_goes_idle(&vs).unwrap();
        *vs.write().unwrap() = None;
        idle::end(&root);
        assert!(!idle::is(&root) && vs.read().unwrap().is_none());
        assert!(!back_from_idle(&vs, &root, |_| panic!("not open")).unwrap());
        assert!(open_goes_idle(&vs).is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn what_changed_in_the_vault_while_it_came_out_is_followed() {
        let root = tmp("catch-up");
        let mut v = Vault::create(&root, "a long enough passphrase").unwrap();
        let src = root.join("src.bin");
        let add = |v: &mut Vault, rel: &str| {
            fs::write(&src, rel.as_bytes()).unwrap();
            v.add_file(&src, rel).unwrap().id
        };
        let (a, b, c) = (add(&mut v, "a.jpg"), add(&mut v, "b.jpg"), add(&mut v, "c.jpg"));
        fs::remove_file(&src).unwrap();
        let mut made = vec![];
        for (id, rel) in [(&a, "a.jpg"), (&b, "b.jpg"), (&c, "c.jpg")] {
            let out = free_place(&root, rel);
            v.export(id, &out).unwrap();
            made.push((id.clone(), rel.to_string(), out));
        }
        // Meanwhile: b deleted, c moved, d put in.
        v.remove("b.jpg").unwrap();
        v.rename("c.jpg", "Album/c.jpg").unwrap();
        fs::write(&src, b"d.jpg").unwrap();
        v.add_file(&src, "d.jpg").unwrap();
        fs::remove_file(&src).unwrap();
        catch_up(&v, &root, &mut made).unwrap();
        assert_eq!(fs::read(root.join("a.jpg")).unwrap(), b"a.jpg");
        assert!(!root.join("b.jpg").exists());
        assert!(!root.join("c.jpg").exists());
        assert_eq!(fs::read(root.join("Album/c.jpg")).unwrap(), b"c.jpg");
        assert_eq!(fs::read(root.join("d.jpg")).unwrap(), b"d.jpg");
        assert_eq!(made.len(), 3);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn the_viewing_statistics_are_found_and_cleared_by_name_in_the_clear_and_in_a_vault() {
        for vaulted in [false, true] {
            let root = tmp(if vaulted { "stats-vault" } else { "stats-plain" });
            let vs: VaultLock = RwLock::new(vaulted.then(|| Vault::create(&root, "a long enough passphrase").unwrap()));
            with_ctx(&vs, &root, |ctx| {
                ctx.save_meta(STATS, "{}").unwrap();
                ctx.save_meta(STATS_OPEN, "{}").unwrap();
                ctx.append_meta_record(&stats_log("2026-12").unwrap(), b"one").unwrap();
                ctx.append_meta_record(&stats_log("2027-01").unwrap(), b"two").unwrap();
                // One an earlier version kept by the year, and documents that only begin alike.
                ctx.append_meta_record("stats.2026", b"old").unwrap();
                ctx.save_meta("statsother", "{}").unwrap();
                ctx.save_meta("tags", "{}").unwrap();
                assert_eq!(stats_docs(ctx), ["stats", "stats.2026", "stats.2026-12", "stats.2027-01", "stats.open"]);
                stats_docs(ctx).iter().try_for_each(|n| ctx.remove_meta(n)).unwrap();
                assert!(stats_docs(ctx).is_empty());
                assert!(ctx.load_meta("tags").unwrap().is_some() && ctx.load_meta("statsother").unwrap().is_some());
                assert!(ctx.load_meta_records("stats.2026-12").unwrap().is_empty());
            });
            let _ = fs::remove_dir_all(&root);
        }
        assert!(stats_log("2026-12").is_ok());
        for bad in ["2026", "2026-1", "../../x", "2026-12/..", "abcd-ef"] {
            assert!(stats_log(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_document_that_wont_read_is_never_saved_over_until_it_reads() {
        let root = tmp("unreadable");
        let v = Vault::create(&root, "a long enough passphrase").unwrap();
        v.write_meta("home", br#"{"blocks":[1,2,3]}"#).unwrap();
        let meta = root.join(vault::VAULT_DIR).join("meta").join("home.enc");
        let good = fs::read(&meta).unwrap();
        // The drive gives back something else for a moment: it won't decrypt.
        fs::write(&meta, b"garbage that isn't the document").unwrap();
        let vs: VaultLock = RwLock::new(Some(v));
        let r = root.to_string_lossy().into_owned();
        assert!(load_json(&vs, &r, "home").is_err());
        // The screen started empty, and tries to save that.
        assert!(save_json(&vs, &r, "home", &serde_json::json!({ "blocks": [] })).unwrap_err().contains("not saved over it"));
        assert_eq!(fs::read(&meta).unwrap(), b"garbage that isn't the document", "left as it was");
        // It reads again: saves go through.
        fs::write(&meta, &good).unwrap();
        assert_eq!(load_json(&vs, &r, "home").unwrap(), serde_json::json!({ "blocks": [1, 2, 3] }));
        save_json(&vs, &r, "home", &serde_json::json!({ "blocks": [1] })).unwrap();
        let _ = fs::remove_dir_all(&root);
    }
}
