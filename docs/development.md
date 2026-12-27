# Developing Quire

Requirements: Node 24 (the version the workflows use), Rust stable, and the
[Tauri prerequisites](https://tauri.app/start/prerequisites/) for your platform.

```sh
npm install
npm run pdfium                          # fetch pdfium (draws PDF albums' pages) into src-tauri/binaries
npm run tauri dev                       # run the app
npm run example                         # the example library (examples/, see its CREDITS.md), set up to open
QUIRE_ROOT=/Volumes/CARD npm run tauri dev   # open a folder at launch
npm run engine                          # build the local engine into src-tauri/binaries (a bundle ships it beside the app; until then the app runs without it)
npm run tauri build                     # bundle (.app on macOS, deb/AppImage, NSIS), pdfium among its resources
npm run tauri build -- --bundles dmg    # also produce a .dmg (needs Finder automation permission)
cd src-tauri && cargo test              # backend unit tests
npm test                                # frontend unit tests (vitest)
npm run lint                            # the React hooks rules (ESLint)
npm run e2e                             # end-to-end: every screen in Chrome against the mock
npm run icon                            # regenerate src-tauri/icons from src/assets/app-icon.svg
```

GitHub Actions: `.github/workflows/ci.yml` runs the frontend and backend tests on every push and
pull request (the backend on macOS, Windows and Linux), `engine.yml` the engine's when it changes,
and `release.yml` bundles the app for all three platforms when a `v*` tag matching the version in
`src-tauri/tauri.conf.json` is pushed, attaching them to a draft release with what the app needs to
update to it (see [docs/releases.md](releases.md)).

A dev build and the released app share the app's data folder (plugins, models, quick unlock), and
only one of them can have a library open at a time: the second is told which copy has it. A copy
that has quit, or is stuck quitting (waiting on a drive that stopped answering), doesn't count.


The bundled icon uses the neutral base palette, because Finder and Explorer cannot follow
the in-app theme. While the app runs, the Dock (macOS) or window and taskbar icon (Windows,
Linux) is re-tinted from the active theme's colours.

The app also accepts a folder as its first command line argument.

## Browser preview (no Tauri)

For fast UI work, the frontend can run in a plain browser against a mocked bridge:

```sh
npm run dev
# open http://localhost:1420/?mock
```

The mock (`src/dev/mock.ts`) serves a fake volume with in-memory move/trash semantics
and expects a static file server for the media on `http://localhost:8787`
(`node e2e/server.mjs`). It is only loaded in dev mode with `?mock` and is never bundled.
`?mock&demo` shows the example library instead of the made-up pictures (see below).

`npm run e2e` (or `npm run e2e -- people` for the scenes with that in their name) runs the
app against the mock with made-up pictures (`?mock&e2e`, drawn by `e2e/server.mjs`), in the
installed Chrome (`CHROME=` for another), through every screen at 1440×900 and 1100×720 in a
dark and a light theme. It uses the features that need it (saying yes to tag suggestions,
checking and naming a group of faces, the Find basket), checks each screen for anything
spilling out of its box, cut off, laid over something else or past the window
(`e2e/overflow.js`), and leaves a screenshot of each in `e2e/out` to look over. A scene starts
where the one before it left the app, so scenes named alone only pass when they need nothing from
those before them; `--smoke` runs the first pass only. Find's scenes use a Find plugin beside the
repository that brings a made-up site (`test/fake-site.js`) and shows a page of works once signed
in: with several there, `E2E_FIND=<folder>` names the one.

## iPhone and iPad

The same Rust backend and stores, with touch screens of their own in `src/mobile/` on their own page
(`mobile.html`, chosen by `tauri.ios.conf.json`). `npm run dev` and `http://localhost:1420/mobile.html?mock`
show them in a browser; use a phone-sized WebKit window with touch on. What only iOS can do (opening a
folder and keeping it open, hearing the app leave the screen) is the Swift plugin in `src-tauri/ios-bridge`.

It isn't on the App Store, which needs a paid developer licence, so for now it is for enthusiasts who build
it themselves. A free Apple account is enough, but an install made with one stops opening after seven days
until it is built again.

Needs Xcode, CocoaPods and XcodeGen (`brew install cocoapods xcodegen`) and the Rust targets
`aarch64-apple-ios` and `aarch64-apple-ios-sim`, with `rustup component add llvm-tools`.

```sh
export APPLE_DEVELOPMENT_TEAM=<your team id>   # kept out of the repository
npm run tauri ios build -- --debug --open      # opens Xcode: pick the device and press Run
```

The engine and ffmpeg aren't on iOS: no model runs or video edits, and only Find's platforms can be added
as plugins. iOS draws PDF pages itself, so pdfium isn't needed there. A site's browser check is passed in a
sheet of the app's own, whose browser view then stays hidden as the site's session (`SiteSessions.swift`). The vault locks the moment the app
leaves the screen.

## Screenshots, the demo video and the web demo

The README's screenshots, its looping clip, the demo video and the web demo come from the browser
preview's demo mode: `?mock&demo` shows the example library (`examples/library`, openly licensed:
see its `CREDITS.md`) in place of the made-up test volume, set up as `npm run example` sets it up.
The `Demo` workflow (`.github/workflows/demo.yml`) makes them when a release is published, or when
run by hand, and publishes them with GitHub Pages at <https://quire-org.github.io/quire/>, where the
README shows them; nothing of them is kept in the repository. The tooling is in `demo/`, with
packages of its own, and runs the same way here:

```sh
cd demo
npm install
npm run all        # capture, then render into out/site what the workflow publishes
```

- `npm run capture` walks through the preview in Chrome with Playwright (`capture.mjs`, on the
  helpers in `kit.mjs`) and keeps each step as a frame, with the key pressed or the click that led
  to it (`public/scenes`). `script.json` says how the frames make the video: its title and end,
  each part's caption, frames, zoom and scrolling, the screenshots and the loop.
- `npm run video` renders the video with [Remotion](https://www.remotion.dev) (`src/`):
  `out/site/quire-demo.mp4`.
- `npm run stills` renders the screenshots into `out/site/screenshots`.
- `npm run loop` makes the README's looping clip, `out/site/quire-demo.webp` (needs ffmpeg).
- `npm run web` builds the web demo into `out/site/demo` (<https://quire-org.github.io/quire/demo/>):
  the app built for a plain browser with `VITE_DEMO`, so it always runs on the mock in its demo
  mode, with the example library's pictures beside it. Nothing done there is saved.
- `npm run studio` opens Remotion's studio, to watch the video while changing it.

- `npm run workflows` makes the workflow videos the README links to, one per folder in
  `workflows/` (a capture and a `script.json` each, on the same kit), into `out/site` beside
  Quire's own with a screenshot and a card-sized looping clip each (`<name>-demo.webp`, what the
  README's cards show: an animated picture plays by itself there, where a video can't);
  `npm run workflows -- manga` makes only that one. Two of them show official plugins, which the
  Demo workflow clones beside the checkout, where the preview's file server finds a plugin by its id
  (and the pictures its made-up site brings). A capture can set the demo mode's hooks before the app
  loads (`init`): `__demoFiles` adds files served from elsewhere on the file server (the manga
  video's album is an official plugin's test pages) and `__demoEngine` answers the engine's runs (there
  with the run recorded beside each page). The faces in the demo mode are the ones Quire's face
  finder found in the example library, kept in `examples/faces.json`.

A plugin's repository can make its own the same way: a capture on `kit.mjs` (from a checkout of
Quire beside the plugin, where the preview's file server finds it by its id; `?mock&demo&find=<id>`
runs a Find plugin against the made-up site in its `test/fake-site.js`) and a `script.json`, then
`node render.mjs video --work <its demo folder>` (and `stills`, and `loop.mjs --work`) in Quire's
`demo/`, which write into that folder's `out/site`.

Remotion is free for individuals and small teams; a larger company needs its company licence.

## Project layout

```
src-tauri/src/                The backend: Tauri commands and what they work on
  lib.rs         The app's setup: the list of commands, the protocols, what every command shares
  main.rs        Starts the app
  claim.rs       One copy of the app per library; opening and closing a library
  documents.rs   Commands for the library file and its documents (history, views, Home, People, …)
  scan.rs        Commands that scan: Sort's queue, everything for Browse, a folder, the trash, PDFs
  files.rs       Commands that move files: Sort's moves, trash and undo, the Files tab
  importing.rs   Commands for Import: what the sources hold, copying them in
  albumcmds.rs   Commands for albums and PDFs as albums
  editing.rs     Commands for edits, pictures a plugin writes, saved versions and Revert
  mediainfo.rs   Commands that say what a file is: hashes, fingerprints, RAW previews, EXIF
  video.rs       Videos through ffmpeg: length, frames, strips, combining two
  tagging.rs     Commands for tags and the tag index: views, similarity, learning, the indexing run
  faces.rs       Commands for People: the face index, scanning, marking, matching
  vaultcmds.rs   Commands for the vault: status, unlock, keys, and its long jobs (encrypt, remove, mark)
  disk.rs        Commands for the drive: health, speed, wipe, backup
  plugincmds.rs  Commands for plugins: list, install, update, settings, storage, GitHub sign-in
  pluginweb.rs   A plugin's windows onto a site: sign-in, browser check, reading pages
  downloads.rs   Find's downloads and the pictures fetched for a plugin
  enginecmds.rs  Commands for the local engine: a plugin's run, hardware, the models
  protocols.rs   What thumb://, media:// and vault:// answer, and that only the app's own window may ask
  assets.rs      Which folders the window may load pictures from directly
  jobs.rs        Backend jobs as Activity sees them: the control a command runs under, batches
  dpapi.rs       Windows only: sealing a secret to the user's account
  tests.rs       Tests that cross areas
  library.rs     .quire.json on the volume (targets, ratings, trash dir)
  libdocs.rs     The library's own documents, moved into a vault and out of it by name
  fsx.rs         Storage layer treating plain files and vault entries alike (scan, move, read)
  listing.rs     The folder tree, remembered between scans
  media.rs       Recursive scan and grouping of RAW/JPEG/sidecar/live-photo pairs
  albums.rs      Album folders: scan subfolders, decode escaped names, move a folder as a whole
  pdf.rs         PDFs as albums, each page a picture
  ops.rs         Collision-safe names, moves across drives, trash purge
  dupes.rs       Content fingerprints and perceptual image hashes (pHash, dHash)
  versions.rs    Versions: a picture made from another keeps a link to it, and replaced originals are kept
  edit.rs        Edits (rotate, upscale, convert), never in place
  thumbs.rs      Small copies of pictures for the grids
  preview.rs     Embedded JPEG extraction from RAW files
  vault.rs       Encrypted vault: key slots (passphrase, recovery code), chunked objects, index, meta
  quick.rs       Quick unlock: the vault's key behind the system's own authentication
  serve.rs       One vault object served to ffmpeg over a private local address
  staged.rs      Find's downloads, held encrypted until Import has them
  backup.rs      Incremental backup: plan (new/changed/moved/extra), run with progress, mirror
  drive.rs       Drive info, maker apps, read benchmark, readability check
  wipe.rs        Wiping a whole drive, or all of it but the vault and the library's own files
  jobctl.rs      Pause and stop for long backend jobs (Activity's buttons)
  engine.rs      Runs the local engine as its own process
  plugins.rs     Plugin registry: GitHub/folder install, updates, storage, network proxy
  github.rs      Signing in to GitHub, for plugins in private repositories
  update.rs      The app updating itself from its GitHub releases
  ios.rs         The iPhone and iPad app: the library's folder and leaving the screen
  formerly.rs    What was kept under the app's earlier name, taken over under the current one
  plugin_frame.html  The page a plugin runs in
src-tauri/crypto/             The vault's cipher and passphrase hashing (optimised in dev builds too)
src-tauri/tags/               The tag index, the face index and per-tag learning
src-tauri/ios-bridge/         The Swift plugin for what only iOS can do
engine/                       The local engine: models for tags, faces, stickers, text and cut-outs, and plugins' WebAssembly modules (engine/sdk is what those modules build on)
src/
  main.tsx, App.tsx, app.css  The computer's page: start-up, the frame around the screens, the shared styles
  look.ts        The fonts, the themes and the stylesheet, shared with the phone's page
  store.ts       App state (zustand): the open library, queue, ratings, moves, undo, full item list
  *Store.ts      One store for each feature: artists, duplicates, edit, find (and its source), people, series, similar, tags, versions
  screens/       One file per screen: Home, Browse, Viewer, Files, Albums, Dupes, Find, People, Tags, Artists, Scrapbook, Drive, Backup, Settings, Trash and the dialogs
  components/    What screens share: media stage, thumbnails, pickers, popovers, Activity, the plugin host, the sticker book
  home/          Home's free board of blocks: the blocks, the board, stickers, statistics
  scrapbook/     Album covers, tag banners, stickers and boards: their model, looks, cut-outs and drawing
  plugins/       Plugin bridge: sdk.js (runs in the plugin frame), host.ts (permission checks), permissions
  lib/           Helpers with no screen of their own: api.ts (calls to the backend), jobs.ts (Activity's job types), moves.ts and reconcile.ts (keys follow files), settingsHome.ts (where a setting is kept), hotkeys, dupes, similar and more
  mobile/        The iPhone and iPad screens, on their own page (mobile.html)
  themes/        base.css (tokens + components), one CSS file for each theme, index.ts (registry)
  dev/mock.ts    Browser-only Tauri bridge mock
  assets/        The app icon, stickers and the themes' sounds
  test/          Unit tests (vitest)
e2e/             End-to-end run against the mock, with its file server
demo/            Screenshots, the demo video and the web demo (above)
scripts/         Fetching pdfium, building the engine, the example library, the icon
examples/        The example library
docs/            The guide, the plugin API reference, the engine, activity, releases, brand
```

## Themes

All styling reads CSS custom properties defined in `src/themes/base.css`. A theme is a
CSS file that overrides those properties under `[data-theme="<id>"]` and may add
decorations (overlays, clip paths). To add one: create `src/themes/<id>.css`, import it
in `src/main.tsx`, and add an entry to `themes` in `src/themes/index.ts`. Shipped themes:
**Night City** (Cyberpunk 2077: acid yellow, cyan, red, cut corners, scanlines),
**Ghost** (quiet monochrome), **Cozy** (light, warm cream with dusty rose and sage,
rounded corners, Nunito), **Midnight** (Night City's cuts in cool blue and silver,
Orbitron), **Sunset** (peach, apricot and plum, gradients, Quicksand) and **Gallery**
(white, nearly chromeless, Manrope), **Manga** (paper and ink, screentone, a sakura accent).
Every theme has a light and a dark side: its own take, not an inversion (a daylight Night City
is pale concrete under the same acid yellow; a dark Manga is white ink on black paper). The
mode is chosen after the theme, in Settings or the Home's Theme block: Light, Dark, or System,
which follows macOS as it changes; the theme's stylesheet keeps the other mode's tokens under
`[data-theme="<id>"][data-mode="<light|dark>"]`. Icons are Phosphor, with the weight chosen per
theme (fill for Night City, bold for Midnight, duotone for Cozy and Sunset, thin for Gallery),
and the dark looks add a subtle film-grain overlay. Each theme also has its own sounds, off until
turned on in Settings → Look and reading (menus' and sorting's each on by themselves, one
volume), all low and soft, a touch rather than a feature: Night City muted synth, Midnight slow
sweeps and a low chime, Cozy drops of water, Sunset rounded tones, Manga paper, Gallery and Ghost
almost nothing. A theme's sounds are named in `THEME_SOUNDS` (`src/lib/sounds.ts`); the files are
[Kenney's Interface Sounds](https://kenney.nl/assets/interface-sounds) (CC0), in
`src/assets/sounds` with their licence.


## Ideas

- EXIF capture date for sorting and info
- Optional in-memory downscaled thumbnails for very large grids
- Write ratings into XMP sidecars for Lightroom and friends
- Side-by-side compare, zoom to 100%
- Duplicate scan: audio fingerprinting for videos, scenes beyond the first 10 minutes
- Linux / Windows: the release workflow builds them, but they have not been run yet (HEIC and
  RAW previews there will need a decoder, since those webviews do not decode HEIC)
