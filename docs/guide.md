# Using Quire

How Quire works, screen by screen, and its keys. The [README](../README.md) has the short version.

## How it works

- **Open a folder** (SD card, external drive, or any directory). The app scans it
  recursively. Next time the app starts, the library open last reopens by itself when its
  drive is plugged in; the start card picks another, each recent folder with an icon for what
  it is on (this computer, a USB drive, a memory card, an external drive, the network), as
  it was when last open. *Clear* empties that list (the folders stay as they are; the app then
  starts with none open). With no library open the card still has **Settings** (`G`): the
  look, plugins and updates, which need none. What you change there is the app's own
  (see below), and Activity (the progress ring) is there for what it starts. The keys (`?`) are there too.
- **Home** (`⇧H`, or click QUIRE in the top bar): what a library opens on, a board of
  blocks you build. A first visit offers presets (Everything, Sorting desk, Reading room,
  Collector, Gallery). **Arrange** keeps the board as it is shown and puts its controls in the
  top bar: **Add** opens a menu of every kind of block (click to add, or drag onto the board;
  kinds already there are marked), a block is moved by dragging, sized by its corner and taken
  off by the × over its corner, and a block clicked opens its settings in a panel over the board
  (arrows move it, ⇧ arrows size it, `⌫` takes it off, `Esc` closes the panel, then Arrange);
  `⌘Z` takes a change back. **Fit** (in Arrange) stretches the blocks so the board fills the
  window with no scrolling, as soon as the window is tall enough for every block at its smallest;
  a shorter window scrolls as before. Blocks: what waits to sort, Import, Who is this?, faces to check,
  duplicates, series to decide, what saved Find searches found (each platform under its logo),
  what is in Find's basket (a row per platform under its logo, or the first few of each with
  their logo when small), what extensions share, artists new with your imports; the albums you were reading
  at their page, recently viewed, where you were, **Jump in** (saved searches you pick,
  from any platform: one click runs it in its platform's Find); this day in other years,
  **Pictures** (the newest first or a random handful, of the pictures its filters choose: your
  favourites, a person, a folder), a slideshow, one picture (pinned or new each day), Scrapbook
  covers; **A statistic** (numbers: how many pictures, videos, albums, people, tags, how much
  room, what you viewed and for how long, each a count or a share; or a chart: file types,
  folders, ratings, tags, people, artists, what was added when, time spent, as a pie, bars or a
  line); Activity, the drive, backup; shortcuts to screens,
  Find platforms and plugins; the Theme, every look drawn in its own colours (its key goes to the
  next). Every picture block narrows its pictures with Browse's own filters
  (where, folders, type, tags, rating, artists, people) or shows one album's pages. Each block
  has its own name, shown or not; a big enough picture block (4×3 cells up) can be a mosaic,
  each picture in its own shape; buttons fit their block (whole names, shortened, icons, then
  "+N"); `1`–`9` do the first nine blocks' actions and `⏎` sorts. **Stickers** go anywhere over
  the board (Stickers in Arrange: one from the shelf, or a random one, a new pick each time the
  Home opens from the categories and cut-outs you choose, the cut-outs narrowed by Browse's
  filters on the pictures they came from); in Arrange each is dragged, sized by a corner, turned
  by its knob, set up by a click (look, cut edge, flipped, front or back); while arranging, a
  random sticker shows the shapes of the stickers it may pick, black with a white edge and a
  question mark, one after another, and is one of its picks once Arrange ends; a pick is kept
  within the square it was placed in. Arrange also says which folders the Home may show pictures from (all, all but some,
  only some): every picture block keeps to it, faces and work waiting included, and a Scrapbook board with
  a picture from a folder left out stays off it; a folder
  renamed in Finder takes its setting along. What the library opens on (Home, Sort, or where you were) is set in Settings › Look
  and reading. Kept with the
  library, in its vault when it has one, following folders and pictures through moves. Seeing a
  picture on the Home isn't a view: only the viewer counts one.
- **Nothing is stored inside the app.** Target folders and ratings live in
  `.quire.json` at the root of the folder you opened, so they travel with the
  media. Every rated file also gets an identity (size, modification time, name and a
  content fingerprint), so if you move or rename it outside the app, its rating and
  history are re-attached on the next scan. Duplicate-scan fingerprints are cached in `.quire.cache.json` next to it
  (safe to delete). Settings (the theme, sounds, going online and the rest) set while a
  library is open are kept with it too, and win whenever it is open. The app has settings of
  its own, on the computer: they show while no library is open, and a library uses them for
  whatever was never set in it, and a new library starts with them. The start card's Settings
  has only the look, plugins and updates; the rest of the app's own (Going online, the
  slideshow and so on) is changed through a library told to use the app's settings. In a
  library, a grouped setting (sounds, the slideshow, Going online) keeps only the field you
  changed, so the others go on following the app. *Use the app's settings* (in Settings, under the library's path) has a library use the app's for all of
  them and change them; its own are put aside until that is turned off. Beside those, only
  the recent-folders list and how screens are laid out (panels, grid sizes, filters) stay
  on the computer, with the plugins you installed.
- **Sorting moves files** on disk, immediately. The last actions can be undone with
  `⌘Z`. Target folders can be anywhere; folders inside the opened root are excluded from
  the unsorted queue. Sort keeps your place: back from another screen, it opens on the picture
  you left, or the next one if that was sorted meanwhile.
- **Buckets** (Professional, Personal…) are target folders that file by the day: what goes
  in lands in `<folder>/<year>/<day>/`, parts of 1000 past that. Inside a bucket you make
  your own folders at any depth (`Professional/Weddings/James & Amy`), and each files the
  same way. Import brings pictures into any of them or a new one (`Weddings > James & Amy`),
  `⇧` and a bucket's key sorts into one, and *Organise what's here* files pictures left
  loose in them (moved there in Finder, say) where they are. A folder of yours can't be
  named like a year or a day (`2019`, `2026-03-14`): the app would take it for its own.
  Copies already in the library that Import leaves out can go to the trash: each only once it
  is read the same byte for byte as the copy kept, its rating, tags and the rest kept with that
  copy, and `⌘Z` brings them all back.
- **Delete** moves to `_deleted/` inside the root. Settings → Trash shows what is there,
  lets you restore items (back to where they came from; an album trashed whole comes back
  whole, with its rating, tags and translation link), and has an *Empty trash* button that
  permanently deletes. A file deleted outside the app keeps its rating and tags for a month,
  in case it comes back; after that they are let go.
- **Pairs travel together.** `IMG_0001.CR2` + `IMG_0001.JPG` (+ `.xmp`), or a live photo's
  `.HEIC` + `.MOV`, are treated as one item and moved as a group.
- **RAW files** are displayed via the JPEG preview embedded in the RAW. HEIC and video
  decoding use the system webview (WebKit on macOS).
- **Going online** (Settings): with "Ask before going online" on, nothing an extension fetches
  (Find's searches, works and pictures, artists' pages on platforms, the basket's pictures, saved
  searches checked, extensions' own requests) goes out until you press Connect, which stands where
  those would show: for every platform at once or each on its own, until the app closes or until
  Disconnect. A library can turn asking on but not off, and a connection kept in a library's file
  stands only on the computer that kept it. For mobile data or a public Wi-Fi. Platforms' and their
  sites' icons are kept with the library once fetched (on connecting, and as a site is added),
  so they show while nothing may go online.
- **Browse** (`B`) shows everything under the opened folder, including target folders
  and any targets outside it, as one virtualised masonry grid (tiles keep their shape;
  only the visible part is rendered, so thousands of items scroll smoothly). Narrow it
  down by location (unsorted, a target, recently viewed, never viewed), type, folders,
  rating, or a name search; order by name, date, size or rating, or shuffle. ⌘-click,
  ⇧-click or *Select mode* select several tiles; the bar at the top then rates, moves or
  trashes them all, and the usual keys act on the selection. View history is kept in
  `.quire.history.json` next to the media. *Surprise me* (`R`) jumps to a random
  item, favouring ones you have not looked at lately.
- **Top bar** in the viewer: position counter, a slideshow play button with a menu (interval,
  hide HUD while playing, shuffle, surprise me), a *Go to* menu for Browse / Albums /
  Duplicates / Files, Settings and help. Fit/fill, hide HUD, immersive and fullscreen are
  keys only (`X`, `H`, `C`, `F`); fit/fill is also in Settings.
- **Loupe**: click an image to zoom to 200% at the cursor (Lightroom style), click again to
  fit, drag to pan; `Z` cycles fit / 100% / 200%. In edit mode both panes zoom and pan
  together so the same spot can be compared.
- **Viewer extras**: playback speed (`[`, `]`, `\`, or the speed button), frame stepping
  with `,` and `.` while paused, a thumbnail of the frame under the cursor when hovering
  the progress bar, and immersive mode (`C`): black background, no HUD, cursor hidden.
- **Albums** (`A`): pick one or more *album folders* in Settings. Every subfolder of an album
  folder is an album: it never appears in the main grid or the sorting queue, and the Albums
  screen shows it as one card with the first image as cover. Albums get their own 1 to 10
  rating (`⌘Z` undoes one). An album stays in its album folder: its pages aren't sorted into
  targets, and it moves as a folder, in Files. *As single pictures…* (right-click it)
  takes one apart instead: its pages go into a target, each with the album's tags and artist, and
  `⌘Z` makes it an album again. A PDF directly in an album folder is
  an album too (pages drawn by pdfium; tagged, compared for duplicates and encrypted like any
  other), never a picture of its own; Import puts PDFs there, and *Find albums* offers ones
  elsewhere, those the tagger takes for comics first. The sidebar filters albums by
  album folder, content (photos only, videos, both), rating and name, orders by name, date,
  size, count or rating, shuffles, and *Slideshow* (`⏎`) plays the visible albums one after
  another, each one read as the slideshow comes to it. In the viewer `Home` and `End` go to an
  album's first and last page; its last page stops there and says *End*, and `→` once more goes
  on to the next album of a slideshow. Folders with URL-escaped names
  (`My%20Trip`, `Z%C3%BCrich`) can be decoded to their real names, either on demand with a
  preview of every rename, or automatically on each album scan (option on the Albums screen).
- **Drive health** (Settings → Drive health) shows the volume's bus (SD, USB, NVMe...),
  maker, model, serial, firmware, file system and capacity, the USB link speed (and whether
  the cable or port holds it back), SMART data when the device reports it (through
  `smartctl` if smartmontools is installed), a cache-bypassing read-speed benchmark with
  typical ranges for the device type, and a readability check (in Activity) that reads every
  byte of every file and lists the ones that fail. The maker's own apps, when installed, open
  from there for firmware and settings, which only they can change. SD cards expose no wear counters to a computer, so the
  panel says so instead of guessing; read errors and sharp slowdowns are the reliable early
  warnings, and the recommendations reflect that. A library on a drive of its own (a card, a
  stick, an external disk) can be wiped from there before the drive is given away: the whole
  drive (reformatted under a plain name, then every free byte written over, in Activity), or
  everything but the vault (what was on it before it was encrypted, gone for good; the vault and
  what Quire keeps stay untouched).
- **Viewing statistics** (Settings → Look and reading; on unless switched off): what you look at
  is noted, with the library and inside its vault when it has one, and never sent anywhere. Which
  pictures came up in Browse, which were opened, from where and how (picked, next, the slideshow),
  for how long (only while the window is in front and someone is there), a video's place and how
  much of it played, how far each album was read. Info shows it for a picture, a video or an
  album; the Home's statistic block counts from it. It is kept as a log that is only ever added
  to (a file a month, a picture a number in it), and a summary of it that the screens read; the
  log's size is shown in Settings, where it can be cleared.
- **Comparing** (on a phone or tablet: the scales in Browse): what Browse shows, a picture at a
  time, each against the one before it (small in a corner; held, it shows whole). Swiped right
  it is better, left worse, up about the same. Pictures are only set against pictures and videos
  against videos; a series kept together is one card, its front picture the one compared. They
  come in Browse's order, or (the button in its head) each the one whose answer tells the most:
  close calls, and what is known least, with a picture's rating as the first guess of where it
  stands. Only the answers are kept, in the same log, with the filter each sitting ran over,
  whether the viewing statistics are on or off and through a clearing of them; where a picture
  stands is worked out from all of them (the Bradley–Terry model), apart from its rating. Info
  shows it for a picture or video; nothing else uses it yet.
- **Vault** (Settings → Encrypt folder…): optional per-folder encryption. Every file becomes
  an opaque blob with a random name under `.vault/objects/`; file names, folders, sizes and
  times exist only in an encrypted index, and the library, history and hash cache are
  encrypted too. Keys: Argon2id from your passphrase wraps a random data key, so the
  passphrase can change without re-encrypting; files use XChaCha20-Poly1305 in 64 KiB chunks
  so videos stay seekable, served to the viewer through a `vault://` protocol with Range
  support. A **recovery code** is shown once at creation (a second key slot); it unlocks the
  vault and lets you set a new passphrase. Files the camera writes later stay plain until
  you press *Encrypt new files*; they still show and sort in the meantime. *Export* writes
  readable copies elsewhere, *Remove vault* decrypts everything back in place. Forgetting
  both passphrase and code means the files are gone: there is no other way in, by design.
  **Quick unlock**: the Vault dialog can remember the vault on the current computer. On macOS
  the data key is kept in your Keychain and handed out only after Touch ID (or the login
  password); on Windows it is a file in the app's data folder, sealed by Windows to your
  account and handed out after Windows Hello. Linux has no standard prompt, so there the login session is the
  only gate. Only on that machine; passphrase and recovery code keep working. (The Keychain
  binds its trust to the exact binary: an unsigned development build may show an "allow
  access" dialog after a rebuild, which can hide behind the window. A signed release doesn't.)
  On a phone or tablet the vault locks as Quire leaves the screen, and nothing of the library
  shows on coming back before the lock does. With Face ID on, it is asked for at once, as the
  app starts and as it comes back; the lock opens with the passphrase or the recovery code too.
  **Idle** (`⌘L`, the moon in the top bar, or *Go idle* on the Vault page; on a computer) hides
  the whole app behind a lock while what runs in Activity goes on and finishes: a long import or an
  Encrypt can be left alone without leaving the library open. The lock says how much is running and
  how far it is, never what. The passphrase, the recovery code or quick unlock brings everything
  back as it was left; boards in windows of their own, and a site's sign-in, close. For a minute
  after the last activity the vault stays open behind the lock, then it is locked for good (its key
  leaves memory), which changes nothing about coming back. A paused activity counts as running.
  **When you're away** (the Vault page) does it by itself: go idle, or lock and close (which ends
  what runs), after as many minutes as you choose without a key, the pointer or a touch in Quire.
  It says so half a minute before. A video playing counts as you being there until it has played
  through once; a slideshow doesn't. With *Exclude boards*, no time counts while a board is open in
  its own window, as a reference beside a drawing app. A computer that slept past the time finds the vault idle or
  closed as it wakes. When something is unfinished (an edit, a cover, an open dialog, a new
  recovery code not ticked as saved) or couldn't be saved, the vault goes idle in place of closing,
  so nothing is lost. The choice is kept with the library.
  **A new passphrase or recovery code** (in the Vault page, on the computer or the phone) asks
  you to show it's you first, in whichever way you have: the current passphrase, the recovery
  code, or Touch ID / Face ID on a Mac or phone that remembers the vault. So a passphrase
  forgotten because Touch ID always opens the vault can still be replaced. For this, Touch ID
  and Face ID must be your finger or face: the login password or the phone's passcode isn't
  enough, and Windows Hello and Linux don't offer it (the passphrase or code does). Right after
  unlocking with the recovery code, a new passphrase needs no other proof for ten minutes. A new
  recovery code is shown until you tick that it is saved: Settings stays on it till then. A
  recovery code isn't used up by unlocking: it keeps working until you make a new one, which
  replaces it.
  **Recent unlocks** lists each unlock, new passphrase and new recovery code: when, on which
  device (the name it gives itself) and how. It is kept inside the vault, encrypted, the
  latest 100 unlocks (new passphrases and codes always stay); unlocks from one device the same
  way, each within half an hour of the last, are one line ("Unlocked 12 times with Face ID").
  Wrong passphrases or codes, at unlock or on the Vault page, are counted on the device they
  were typed on and show with its next unlock (nothing can be written into a locked vault):
  unlocking there then says so ("2 wrong tries on this device since the last unlock"). A library without a vault
  keeps no such log, and removing the vault removes it.
  What a vault cannot do: stop someone who has your passphrase, or who sits at your unlocked
  Mac, from reading the files (idle keeps out whoever sits at the app, but while something runs
  the key is in the computer's memory, as with the vault open). Blob sizes also remain visible.
  The vault spreads its files over 256 folders, so no folder grows huge (a vault from an
  earlier version moves into them by itself, as a job in Activity). A FAT32 drive stores no
  file of 4 GB or more and looks a file up one folder entry at a time: exFAT or APFS suit a
  vault better, and the Vault page says so on a FAT32 drive.
- **Edit mode** (`T`, or Edit in the viewer and the Browse selection bar): the stage splits
  into original and live preview, and the bottom bar becomes the toolbox: rotate, flip,
  crop (free or fixed aspect, drawn on the preview), resize to a width or upscale 2×/4×
  (Lanczos), and for videos trim with in/out sliders, speed 0.25× to 4×, mute, and "Frame"
  to save a still. Convert to JPEG/PNG/WebP/TIFF or MP4 H.264/H.265, WebM, GIF, MP3; the
  quality choice only appears for lossy targets. *Overwrite* puts the result in the
  original's place and carries the rating over, *Save as copy* keeps both and adds a suffix;
  a Browse selection applies the same edits to every item. Plugins that change a picture
  (cleaning up or lettering pages, say) open from the viewer's **Plugins** menu (the puzzle
  piece in its bar, one button however many are installed): picking one opens its panel at the
  right, and `Esc` closes it. Photos in common formats are processed in Rust; videos,
  HEIC and anything else use **ffmpeg** when installed (`brew install ffmpeg`). Rotation,
  trim and mute on videos are lossless (no re-encode) when nothing else is changed. Works
  on vault items too. EXIF metadata is not carried over to edited photos.
- **Versions**: whatever an edit or a plugin makes from a picture remembers what it was made
  from, by both files' content, so the link holds however either is moved or renamed (in
  Finder too). An original that was overwritten is kept out of sight with the library
  (encrypted, in a vault): Info shows what a picture was made from, `O` in the viewer shows
  that picture, and *Revert* puts it back in its place (⌘Z undoes that). It goes for good with
  its version when the trash is emptied; the Trash page says how much is kept and can let it
  all go. The duplicate check pairs each version with its original, and Import knows a picture
  you already have a version of.
- **Files** (`E`): a file manager over the opened folder, for every file and folder, not
  only media. Icon view (thumbnails for media, typed glyphs for the rest, size slider) or
  list view; double-click a media file to open it in the viewer with its folder as the queue. Drag files from the desktop onto it to add them (encrypted on the way in when
  a vault is open), drag rows onto folders or breadcrumbs to move them, rename, delete,
  export, new folder. A RAW and its JPEG, a live photo's clip and a sidecar move, rename and
  delete with their picture. Delete (`⌫`) puts into the trash, where *Restore* puts each back;
  `⌥⌫` (or ⌥-click on Delete) deletes for good, after saying how many files that is with what is
  in the folders. `⌘Z` takes back a rename, a move or a trashing done here.
- **Backup** (top bar or Settings → Backup…) mirrors the opened folder into a folder on
  another drive, remembered in the library file. A plan is shown first: unchanged files
  (same path, size and time) are skipped, new and changed files copied, files you moved
  between folders are renamed in the backup instead of copied again, and files only in the
  backup are listed and removed only when *Mirror deletions* is on. Copies keep the source
  modification time, go through a temporary name, and can be verified by fingerprint.
  Progress, throughput-based time remaining and a cancel button while it runs.
- **Duplicates** (`D`) scans a scope and groups:
  - *exact copies*: identical content fingerprint (size plus hashed head, middle and
    tail chunks), works for any file type including large videos;
  - *similar photos*: perceptual hash (DCT pHash) distance within the chosen
    sensitivity, so re-encoded, resized or lightly edited copies match. HEIC and other
    formats the Rust side cannot decode are hashed by the webview instead;
  - *videos*: one frame hash per second of footage. Two videos with matching frame
    sequences are the same footage; a shorter clip whose sequence appears inside a
    longer video is reported as contained in it, with the offset. The first 10 minutes
    of each video are analysed. Each group offers *Keep this* (trash the rest) and
    per-file *Trash*; clicking a tile opens the group in the viewer. *Whole pictures* shows
    each one at its own shape, uncropped, so a difference at the top or bottom shows.
  - The scope is a location plus an include/exclude folder tree, optionally with album
    folders. Before scanning, the panel shows how many files are already fingerprinted,
    how many are new, and a time estimate (improved by *Measure*, a short read benchmark).
    While running it shows a countdown, and a pill on every other screen shows progress
    so you can keep sorting. Fingerprinted files carry a ✓ badge in Browse.
  - Removing copies (*Keep this*, *Trash*) carries what was kept for the ones going onto the
    one kept: its rating, source, artist, people and series place.
    An *exact* copy is compared byte for byte before it goes, not only by its
    fingerprint.
- **Local models** (Settings → Local models): the models the app and its plugins run on this
  computer, each downloaded once, when you ask. They are kept in the app's data folder, in the
  opened folder, or in a folder of your choice ("A folder of my choice"): the models go into a
  "Quire models" folder inside the one you pick, so nothing else of yours in it is touched (a
  folder picked before that already holds models keeps being used as it is). *Remove all*
  removes only the models, nothing else in that folder. When the folder can't be read (its
  drive is unplugged), the page says so and still offers the folder choices, to switch back to
  the app's data folder.
- **Series**: a few pictures alike that you keep all of (a burst, glasses on and off, an
  artist's variations of a drawing, saved whenever). Sort suggests them under the picture on
  show: the waiting pictures are looked at once (in Activity), and the ones that look like it
  are offered as a series to keep (click one to leave it out) or not (they aren't offered with
  it again). In Duplicates, a group can be kept as one, or just the ones ticked in it with the rest
  trashed; a Browse selection can be made one or split.
  Kept together (Settings → Look and reading), a series is one stacked tile in Browse, comes up
  whole in Sort and the viewer ("SERIES 2/4"), and one target key files all of it, undone as
  one. Apart, each picture comes on its own. A series is no duplicate, and it follows its
  pictures through moves.
- **Bursts**: shots taken a moment apart by one camera, to choose from. When the picture on show
  in Sort is one of a burst, a strip under it says so; *Choose* (`⇧B`) brings up the whole burst,
  one shot large and the rest in a strip: `←`/`→` go through it, `K` keeps a shot (as many as you
  like), `Z` or a click zooms in, and every shot stays zoomed at the same spot so focus and eyes can
  be compared shot by shot. The sharpest shot is marked, never chosen for you. `⏎` keeps the ticked
  ones and puts the rest in the trash (one `⌘Z` brings them back); *Keep all as a series* keeps every
  one, and *Not a burst* leaves them alone, and neither is offered as a burst again. On a phone or
  tablet it is a swipe deck, winner stays: each shot is set against the one you have (right: better,
  left: not, up: keep both), then what is kept and what goes shows, each a tap to change, before
  anything goes. Duplicates lists every burst among what it scanned, under *Bursts*. A burst is told
  by when each shot was taken (to the fraction of a second when the file has it) and an iPhone's own
  burst mark; looks only split one where the scene changes, so shots cropped their own ways still
  count. Pictures whose files don't say when they were taken are never in one. The longest pause
  between two shots is set in Settings → Look and reading (off, or 1 to 5 seconds; 2 at first). The
  time and camera are read once per picture, with its look-alike fingerprint (in Activity).
- **People** (`P`, in Collections): the real people in the photos and the characters in the
  drawings, together. Faces are found on this computer (SCRFD and AuraFace for photos, and
  for drawings, optionally, deepghs' anime face detector and CCIP; download them in Settings →
  Local models: a picture looked at without the drawings' finder is looked at again once it is
  there), in a scan in Activity that starts by itself once the tag index has nothing to do,
  over the library less the folders you leave out (People or Settings). Videos too, when ffmpeg
  is installed: a few frames spread over each are looked at (one every eight seconds or so),
  the same face in frame after frame kept once, and each face remembers its moment, which its
  crop shows. Faces nobody has named
  come up in groups, "Who is this?": name them (`N`), put them aside (`X`), or, for a drawn
  face, take the anime tagger's guess (`⏎`); `→` `←` move through the groups. "Check all"
  (`C`) shows every face in the group, the ones less like the rest last and marked: untick one
  and it's left out of the name and never found for that person. From then on faces close to
  the faces given someone are suggested for them (on their card and page, least sure first),
  and become theirs only when you say yes (a face double-clicked shows the whole picture it is
  in, the face outlined; right-clicked, it can be said to be someone else's instead); to be
  suggested, two of their faces have to agree,
  and a face more like one you said isn't them (a sister's, say) isn't. A face given someone
  without being checked one by one (from a tag, or with a group named whole) that looks like none
  of their others (someone else in a tagged picture) doesn't count for them until checked: their
  card says how many are "to check". Each person has a page: their pictures
  with the face marked (pick some, or right-click: `X` remove from them, `S` someone else, `U` the portrait), the years
  (click one to see it), who they're often with, rename, "Same as…", and making a person a character
  or a character a person at any time. A click on their portrait shows every face of theirs to choose
  it from, and the one chosen is framed as you like (drag, scroll or the slider to zoom); `U` on a
  picture they are in several times (a manga page) asks which face the same way. A
  character's page also has where they are from (the series in
  their pictures, as the tagger or their platform says, suggested) and their character tag, the
  tagger's name for them that tells the matching who a drawn face is (worked out from their
  pictures or their name, or picked, or none). Each page is under a banner from the
  theme's sticker book that takes stickers anywhere (Stickers on it: one clicked or dragged from
  the shelf, then moved, resized, turned, right-clicked for more). A tag folder you used for people can become people ("From tags…"):
  each tag a person, a tagged picture's only face theirs; the tags go, undoably. A tagged picture
  where none of the faces could be said to be theirs (none found, several, or the one there
  someone else's) keeps them in it: their page lists those pictures, "their face not known", to
  open and say which face it is. In the viewer, the faces button (`⇧P`) outlines the faces in the
  picture on show with who each is: click one to name it, say yes to who it looks like, "Not
  them", "Put aside" (a face, but no one to name: it stays on show, faint, and you aren't asked about
  it again) or "Not a face" (it goes); `⌘Z` takes back the last of these, and the ones before it; one person can have several faces in a picture (a manga page). A face
  the scan missed (too small, turned away) is marked by dragging over it: it looks there alone,
  close up, and in a drawing the part marked is the face if none is found; a marked face is kept
  with its part and looked for there again on a rescan. Someone in a picture whose face doesn't
  show at all can be added to it all the same ("Someone with no face showing…"), and counts in
  Info and the People filter. The screen has three parts (`1` `2` `3`): People (everyone
  named), Suggested (the groups to name, then each person's faces to say yes or no to) and Said
  no (the faces put aside or said not to be faces, and each person's "not them", every one with how like them it is: a
  yes after all, or the no taken back); a person's page has the same three. A name is asked in a
  dialog: who the typing matches is listed under the box, the closest lit, and `⏎` takes it
  (`↑` `↓` another, `⇧⏎` a new one by exactly what is typed). In the viewer several faces can be
  picked at once and named together. On a phone or tablet People shows everyone named and their
  pictures, and a person's suggested faces one at a time: swiped right for yes, left for no, up
  to skip one you aren't sure of (a tag's suggestions the same way, from its page); `…` on their
  page renames them, chooses their portrait and makes a person a character or back. Kept with the
  library, in its vault when it has one, and following pictures through moves.
- **Artists** (`W`, in Collections): who made the pictures, one artist a picture. Each artist has a
  page with their pictures, and when linked to their account on a platform Find has, their icon,
  what they say about themselves and their other pages (website, X: a site a line, the several
  addresses of one account together; a site Find has a plugin for shows its icon and links them
  there in one press), downloaded and kept with the library; they are found by name or by their account (in Latin letters, for a name in another
  script), with their icon wherever one is picked. What comes in through Find is given its artist by
  itself, albums too, and the artist made when there is none yet. The screen has two lists: *Yours*,
  the artists you follow on a platform, add or name yourself, and *From imports*, the others who
  came with what you brought in; right-click one (or the button on their page) to move them to the
  other list, and they stay there. *Merge with…* makes two artists one, such as someone of yours
  and the account an import from another platform came from: pictures, albums, accounts and all. An
  artist you remove isn't made again by an import. A work Find's "Do I have this?"
  surely finds in the library gives its copies the work's artist (undoably; copies with another
  artist are left as they are). Give pictures an artist by hand from a selection in Browse
  (Artist…), the picture on show in Sort (`⇧W`), or an album (right-click it in Albums; an album's
  pages go with it), and from Find's artist pages add them to your artists. Wherever an artist is
  added from a platform (Find's artist page, "Do I have this?"), they can instead be
  linked to one of yours (Link to an existing artist…, names alike first): the account is theirs
  too, and fills in only what they lack. A linked artist's page
  has tabs: *Theirs*; *From* the platform, *in your library*, a look through their works on the platform
  (in Activity, paced for its limits) that finds the ones you have by the duplicate check's
  fingerprints, lenient on a part painted again, to say yes or no to, the
  sure ones at once (each work is fetched once and its fingerprint kept with Find's data, so a
  later look only fetches new works and compares all of them with the library as it is then);
  *Like their style*, your pictures that look like theirs by the tag index (nearer theirs than
  other artists' or ones turned down; guesses, picked and said yes or no to together); and *More
  on* the platform, their newest works not in the library, to look at in Find or put in the basket. Kept
  with the library (in its vault when it has one) and following pictures and albums through moves.
  An artist's page opens with the same banner as a person's, their icon taped on, to put stickers on.
- **Find** (the Find group in the top bar, a tab for each platform) searches and browses
  platforms, one plugin each, added in Settings → Plugins. Sign in once per library, on the platform's own page or with
  what it asks for (a username and key, say), or browse signed out where the platform allows
  (the sign-in is kept with the library, in its vault when it has one, never on this computer); then your feed,
  the artists you follow, your bookmarks, rankings, searches (with tag suggestions) and an
  artist's works show as pictures at their own shapes, and the artists you follow as a list
  with their recent works. Click looks closer (every page, the tags, related works under it,
  a link to the site, and "Following" by the artist's name when you follow them there); `Space` or a tile's corner puts a work in the basket, a shortlist kept
  with the library (up to 1,000 works; a full one says so and takes no more), and importing is
  chosen there. A work taken out of the basket is remembered: it says "Taken out" wherever it
  shows again, with the day in the closer look, and *Hide taken out* leaves such works out of
  lists. In the basket, `Space` (or `⌘A`, or Choose all in its head, for all) chooses works, and
  in a work of several pages, unticking a page leaves it out, and while reading one, `P` (or
  Pick page) picks the page you are on: the work then brings in only the pages picked, and goes into
  the basket chosen to import. Taking the last picked page out again undoes that: the work leaves
  the basket (or is no longer chosen) if picking put it there. The bar of what is chosen shows
  once something is. `C` asks "Do I have this?"
  (Find's own record, the work's id in a file name, and the picture itself against the
  duplicate check's fingerprints); in the basket, "Look for them all" asks it of every work in
  Activity, and what it said is kept with the basket ("In library", "Not in library"). A
  picture found to be a work it didn't come in as (the same work posted on another platform) keeps
  that one beside its own, so it shows as had on both, and Info lists it under "Also on"; Find
  source looks such pictures up too. A picture's source in Info opens in Find, on its platform.
  Right-click has all of it. `I` imports what is chosen: the
  works download in Activity and come in through Import with the duplicate review, single
  pictures into a bucket, a work of several pages as an album, a series or single pictures (Import as,
  looking closer or by right-click; "Make a series…" chooses the pages that belong
  together, as many series as you like, and the others come in on their own), an animation as a GIF
  that keeps each frame's time (256 colours, as GIFs have; no ffmpeg needed). Looked at closer, an
  animation plays (a click or `P` pauses it). The side panel hides on its own by the tab on its edge,
  what is on the right staying; the basket is then a button over the works. Each
  picture keeps where it came from (its id, link, title, artist and tags) through moves, and
  works already in the library are marked. A platform's tags can come typed (artist, series,
  character), shown so on a work, and a character's name tells People who is in it.
  **Find source** (right-click pictures in Browse) looks pictures of yours up on a platform
  that can tell a picture by how it looks, in Activity; what is found waits for a yes (either
  picture clicked shows yours and the work large side by side, to tell whether they are the
  same), and a match said yes to becomes the picture's source as if it had come in through Find (its tags
  linked to yours come in, and it is given its artist). An artist met on two platforms (a page in
  common) is offered to be joined into one on their page in Artists. **Saved searches**: ☆ by a
  search's title (or an artist's page filtered by a tag) keeps it in the side panel; when a
  platform opens they are asked what is new since you last opened them (in Activity, or Check),
  and opening one marks what came since as New. **New to me** hides the works that had passed your
  screen before you opened the list (a work counts once it has been on screen half a second).
  Both, with what has passed your screen, are kept with the library (in its vault when it has one).
  Tile size sets how big the works are. A platform can be one of
  your own sites: Add a site… asks you to allow each one (it and its subdomains, kept with the
  library, in its vault when it has one, and listed in Settings → Plugins to remove), a site behind
  a browser check is passed once in a window of the app's own (then reading the site for the app,
  hidden, from a page of it that runs no scripts), and a platform's galleries can come in as albums with their language. Albums then
  offers to link one work in two languages as original and translation, each on your yes: the
  same artist, most tags the same, and more than one page the same picture with the lettering
  apart (their pages are looked at for it, in Activity). How many pages each has decides
  nothing, and a blank page, or one that many albums carry, counts for nothing.

### Formats

| Kind  | Extensions |
|-------|-----------|
| Image | jpg jpeg png heic heif webp gif bmp tif tiff avif |
| RAW   | cr2 cr3 nef nrw arw srf sr2 dng raf orf rw2 pef srw 3fr erf kdc mrw x3f |
| Video | mp4 mov m4v webm mkv avi mts m2ts mpg mpeg |
| Sidecar (moved with their item) | xmp aae thm lrv pp3 dop |

### Keyboard

| Key | Action |
|-----|--------|
| `1`–`9`, `0` | Rate 1–10 |
| `U` | Clear rating |
| Target hotkey (shown on each button) | Move to that folder |
| `⇧` + a bucket's hotkey (or ⇧-click) | Into a folder of yours in it, or a new one |
| `⌫` / `Delete` | Move to trash |
| `⌘Z` | Undo |
| `←` `→` | Previous / next |
| `Home` `End` | An album's first / last page (else the queue's) |
| `Space`, `M`, `,` `.` | Video: play/pause, mute, scrub 5s |
| `S` | Shuffle the queue |
| `B` | Browse everything (`Esc` back) |
| `D` | Find duplicates (`Esc` back) |
| `A` | Albums (`Esc` back) |
| `⇧H` | Home (or click QUIRE in the top bar) |
| `P` | People |
| `⇧P` | Faces in the picture on show: name them, mark one it missed |
| `W` | Artists |
| `E` | Files |
| `T` | Edit mode, with the plugins' tools (`Esc` cancels) |
| `X` | Fit the whole image, or fill the screen (may crop) |
| `Z` / click | Loupe: 200% at the cursor, click again to fit; Z cycles fit / 100% / 200% |
| `⏎` | Slideshow: auto-advance on a timer (2 to 60 s, picked next to the button); videos play to the end. Hides the HUD like H by default (toggle next to the interval); Esc pauses |
| `C` | Immersive mode (hides the HUD, black background, hidden cursor) |
| `H` | Hide / show the HUD in the viewer, or both the top bar and sidebar on the list screens (each also has its own toggle); in Find, the bar of works chosen to import goes too (`I` still imports) |
| `R` | Surprise me |
| `[` `]` `\` | Playback speed down / up / reset |
| `G` | Settings |
| `I` | Info, beside the picture: who is in it and made it, where it lives and came from, what it was made from, tags, file and camera (an album's page: the album's rating and tags) |
| `O` | Plugin overlays off and on; on an edited picture, what it was made from |
| `F` | Fullscreen |
| `?` | Key reference |

Target hotkeys are auto-assigned from the folder name and editable in Settings. Buttons
hide their key hints; hold ⌘ to reveal them, or press `?` for the full list.

## Plugins

Plugins add buttons, panels, overlays and platforms for Find, and can bring image pipelines of
their own that run in the local engine. Each lives in a repository of its own; nothing in the
app is any one plugin's (see [plugins.md](plugins.md)).

- **Install** in Settings → Plugins by pasting a GitHub link
  (`https://github.com/owner/repo`, or `…/tree/main/folder` for a plugin in a subfolder)
  or a folder path. There is no plugin store.
- **Updates** come from the same GitHub repository: a new version is offered when its
  `plugin.json` has a higher version, in Settings › Updates (with the app's own) and in
  Settings › Plugins. Those asking for nothing new update together; one asking for more is
  reviewed in Plugins first. Folder plugins run in place and pick up edits on Reload.
- **Sandboxed.** Each plugin runs in an isolated frame and only gets the permissions you
  approve: reading media, drawing overlays, controlling the viewer, its own storage,
  running its own pipeline on this computer, and https access to the hosts it names. Encrypted folders are off limits unless you allow a
  plugin there.
- **Network.** The app itself goes online only to look for updates (its own and its
  plugins', on github.com), when you press Check now in Settings › Updates or, if you turn
  it on there, when a library opens. Only plugins you granted a `network:` permission can reach the
  internet, and only the hosts they declared. Installing plugins from GitHub contacts github.com.
- **Find platforms.** A plugin with the `find` permission adds a platform to Find; with
  `login:` it can open that platform's sign-in page in a window of its own, and with
  `library:storage` keep the sign-in with the library.

Plugins and their data live in the app's data folder on this computer, not on the card,
except what a plugin keeps with the library (`library:storage`).
See [docs/plugins.md](plugins.md) to write one.

## Updates

A released app updates itself: Settings › Updates checks GitHub for a newer version (and for
plugins' updates), downloads it as a job in Activity when you say, and puts it in place with a
restart once nothing is running. The download is signed; the app checks the signature, and the
version it was signed for, before replacing anything. Checking when a library opens is off until you
turn it on. A development build doesn't update itself. See [docs/releases.md](releases.md).
