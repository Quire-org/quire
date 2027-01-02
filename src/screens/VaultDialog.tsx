import { useEffect, useState } from "react";
import { useStore } from "../store";
import { api, pickFolder, VAULT_ENCRYPT_TITLE, VAULT_REMOVE_TITLE } from "../lib/api";
import { useJobs } from "../lib/jobs";
import { Modal } from "../components/Modal";
import { Select } from "../components/Select";
import { goIdle, useIdle } from "../idle";
import { formatBytes } from "../lib/format";
import { strength } from "../lib/strength";
import type { AwaySetting, VaultProgress, VaultProof } from "../lib/types";
import { ProofPicker, quickName as nameOfQuick, useProof, VaultLog } from "../components/VaultProof";
import { ClockCounterClockwise, Copy, Fingerprint, Key, LockKey, LockKeyOpen, Moon, ShieldCheck, Warning } from "@phosphor-icons/react";

/**
 * Vault management: create (shows the recovery code once), encrypt plain
 * files, change passphrase, new recovery code (each once the passphrase, the
 * recovery code or Touch ID shows it's the owner), the log of unlocks, export
 * decrypted copies, remove the vault. Unlocking happens in VaultUnlock on the
 * welcome screen.
 */
export function VaultDialog() {
  const s = useStore();
  const v = s.vault;
  const [pass, setPass] = useState("");
  const [pass2, setPass2] = useState("");
  const p = useProof(v);
  /** After a recovery unlock, that is the proof (the backend remembers it, once). */
  const proof: VaultProof | null = s.needsNewPassphrase ? { by: "recovered" } : p.proof;
  /** Bumped as the log gains a line here. */
  const [logSeq, setLogSeq] = useState(0);
  const idle = useIdle((i) => i.on);
  // Kept in the store till it is ticked as saved: Settings stays on it meanwhile.
  const code = s.vaultCode && s.vaultCode.root === s.root ? s.vaultCode.code : null;
  const setCode = (c: string | null) => s.set({ vaultCode: c && s.root ? { root: s.root, code: c } : null });
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<VaultProgress | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  // From Activity, not this window's own state: closed and opened again meanwhile, the job still runs.
  const jobRuns = useJobs((j) => j.jobs.some((x) => x.source === "Vault" && (x.title === VAULT_ENCRYPT_TITLE || x.title === VAULT_REMOVE_TITLE)));
  const whyHeld = jobRuns ? "Encrypting or removing is still running: see Activity" : undefined;

  useEffect(() => {
    void s.refreshVault();
    // As it opens: s.refreshVault is the store's.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const close = () => {
    // The code must be acknowledged first; ticked, closing is as good as Done.
    if (code) {
      if (!saved) return;
      setCode(null);
    }
    s.set({ vaultOpen: false, needsNewPassphrase: false });
  };

  const create = async () => {
    if (!s.root) return;
    if (pass !== pass2) return s.toast("Passphrases do not match", "warn");
    setBusy(true);
    try {
      const c = await api.vaultCreate(s.root, pass);
      setCode(c);
      setPass("");
      setPass2("");
      await s.refreshVault();
      await s.rescan(true);
    } catch (e) {
      s.toast(String(e), "error");
    } finally {
      setBusy(false);
    }
  };

  const encryptAll = async () => {
    const root = s.root;
    if (!root) return;
    setBusy(true);
    setProgress(null);
    try {
      // Files left as they were, or a stop halfway, are said as an error: what was encrypted is, all the same.
      await api
        .vaultEncryptAll(root, setProgress)
        .then((n) => s.toast(`Encrypted ${n} files`, "ok"))
        .catch((e) => s.toast(said(e), "error"));
      if (useStore.getState().root !== root) return;
      await s.refreshVault();
      await s.rescan(true);
      await s.loadAll(true);
    } catch (e) {
      s.toast(said(e), "error");
    } finally {
      setBusy(false);
      setProgress(null);
    }
  };

  /** The backend's refusal while an Encrypt or Remove runs, in plain words. */
  const said = (e: unknown) => (/in Activity/.test(String(e)) ? "Encrypting or removing is still running: wait for it in Activity, then try again." : String(e));

  const changePass = async () => {
    if (pass !== pass2) return s.toast("Passphrases do not match", "warn");
    if (!proof) return;
    setBusy(true);
    try {
      await api.vaultChangePassphrase(proof, pass);
      s.toast("Passphrase changed", "ok");
      s.set({ needsNewPassphrase: false });
      setPass("");
      setPass2("");
      p.clear();
    } catch (e) {
      s.toast(said(e), "error");
      // The recovery unlock no longer stands in (ten minutes on): the usual proofs show instead.
      if (proof.by === "recovered") s.set({ needsNewPassphrase: false });
    } finally {
      setBusy(false);
      setLogSeq((n) => n + 1);
    }
  };

  const newCode = async () => {
    if (!proof) return;
    setBusy(true);
    try {
      setCode(await api.vaultNewRecoveryCode(proof));
      setSaved(false);
      p.clear();
      await s.refreshVault();
    } catch (e) {
      s.toast(said(e), "error");
    } finally {
      setBusy(false);
      setLogSeq((n) => n + 1);
    }
  };

  const exportAll = async () => {
    if (!s.root) return;
    const dest = await pickFolder("Choose where to write decrypted copies");
    if (!dest) return;
    setBusy(true);
    try {
      const all = await s.loadAll(true);
      const paths = all.flatMap((i) => i.files);
      const n = await api.vaultExport(s.root, paths, dest);
      s.toast(`Exported ${n} files`, "ok");
    } catch (e) {
      s.toast(String(e), "error");
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!s.root) return;
    setBusy(true);
    setProgress(null);
    try {
      const n = await api.vaultRemove(s.root, setProgress);
      s.toast(`Decrypted ${n} files, vault removed`, "ok");
      setConfirmRemove(false);
      await s.refreshVault();
      await s.rescan(true);
      await s.loadAll(true);
    } catch (e) {
      s.toast(said(e), "error");
    } finally {
      setBusy(false);
      setProgress(null);
    }
  };

  const pct = progress && progress.totalBytes ? Math.round((progress.bytes / progress.totalBytes) * 100) : 0;
  const st = strength(pass);
  const okPass = pass.length >= 12 && st.label !== "weak" && pass === pass2;
  const meter = pass ? (
    <div className={`strength ${st.label}`}>
      <div className="strength-bar">
        <div className="strength-fill" style={{ width: `${Math.min(100, (st.bits / 90) * 100)}%` }} />
      </div>
      <span className="mono small">
        {st.label} · ~{st.bits} bits · {st.hint}
        {pass.length < 12 ? " · at least 12 characters" : ""}
      </span>
    </div>
  ) : null;
  const quickName = nameOfQuick(v?.quickMethod);
  const toggleQuick = async () => {
    if (!s.root || !v) return;
    setBusy(true);
    try {
      if (v.quickRemembered) {
        await api.vaultForget(s.root);
        s.toast("This computer no longer remembers the vault", "ok");
      } else {
        await api.vaultRemember();
        s.toast(`Remembered. Next time: ${quickName}`, "ok");
      }
      await s.refreshVault();
    } catch (e) {
      s.toast(String(e), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="Vault" onClose={close} wide>
      {code ? (
        <section className="vault-code">
          <h3>
            <Key /> Recovery code
          </h3>
          <p className="dim small">
            This is the only way back in if you forget the passphrase. It is shown once and stored nowhere. Write it down or put it in
            your password manager now.
          </p>
          <div className="code-box mono">{code}</div>
          <div className="row">
            <button className="btn sm" onClick={() => navigator.clipboard?.writeText(code).then(() => s.toast("Copied", "ok"))}>
              <Copy /> Copy
            </button>
            <label className="check side-row">
              <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} /> I have saved this code somewhere safe
            </label>
            <span className="grow" />
            <button className="btn primary" disabled={!saved} onClick={() => setCode(null)}>
              Done
            </button>
          </div>
        </section>
      ) : !v?.exists ? (
        <section>
          <h3>
            <LockKey /> Encrypt this folder
          </h3>
          <p className="dim small">
            Every file becomes an opaque blob with a random name; names, folders and ratings live only in an encrypted index. The
            camera and other apps will no longer be able to read the files, and the app needs the passphrase to open the folder.
          </p>
          <div className="verdict unknown">
            <p className="small">
              <Warning /> Without the passphrase or the recovery code the files are gone for good. There is no other way in, by design.
            </p>
          </div>
          {v?.format === "msdos" && <Fat32Note />}
          <div className="row">
            <input className="input grow" type="password" placeholder="Passphrase (12+ characters, or four random words)" value={pass} onChange={(e) => setPass(e.target.value)} />
            <input className="input grow" type="password" placeholder="Repeat" value={pass2} onChange={(e) => setPass2(e.target.value)} />
            <button className="btn primary" disabled={busy || !okPass} onClick={() => void create()}>
              Create vault
            </button>
          </div>
          {meter}
        </section>
      ) : (
        <>
          <section>
            <div className="sec-head">
              <h3>
                <ShieldCheck /> Vault is {v.unlocked ? "unlocked" : "locked"}
              </h3>
              <div className="side-row">
                {v.unlocked && (
                  <button className="btn sm" onClick={() => void goIdle()} title="⌘L">
                    <Moon /> Go idle
                  </button>
                )}
                <button className="btn sm" onClick={() => void s.lockVault()}>
                  <LockKey /> Lock and close
                </button>
              </div>
            </div>
            <div className="drive-grid mono small">
              <span className="label">Encrypted</span>
              <span>{v.encryptedFiles} files</span>
              <span className="label">Still plain</span>
              <span className={v.plaintextFiles ? "accent-text" : "dim"}>
                {v.plaintextFiles} files · {formatBytes(v.plaintextBytes)}
              </span>
              <span className="label">Recovery code</span>
              <span>{v.hasRecovery ? "set" : "none"}</span>
              {v.format && (
                <>
                  <span className="label">Drive format</span>
                  <span>{FORMATS[v.format] ?? v.format}</span>
                </>
              )}
            </div>
            {v.format === "msdos" && <Fat32Note />}
            {v.plaintextFiles > 0 && (
              <div className="row" style={{ marginTop: 8 }}>
                <button className="btn primary" disabled={busy || jobRuns} title={whyHeld} onClick={() => void encryptAll()}>
                  <LockKey /> Encrypt {v.plaintextFiles} new files
                </button>
                <span className="dim small">Files the camera or another app wrote since the last time. Plaintext is deleted once encrypted.</span>
              </div>
            )}
            {progress && (
              <div className="progress" style={{ marginTop: 8 }}>
                <div className="progress-bar">
                  <div className="progress-fill" style={{ width: `${pct}%` }} />
                </div>
                <div className="mono faint small ellipsis">
                  {progress.done}/{progress.total} · {formatBytes(progress.bytes)} of {formatBytes(progress.totalBytes)} · {progress.current}
                </div>
              </div>
            )}
          </section>

          {v.unlocked && (
            <>
              <hr className="rule" />
              <Away />
            </>
          )}

          <hr className="rule" />
          <section>
            <div className="sec-head">
              <h3>
                <Fingerprint /> Quick unlock on this computer
              </h3>
              <button className={`btn sm ${v.quickRemembered ? "active" : "primary"}`} disabled={busy} onClick={() => void toggleQuick()}>
                {v.quickRemembered ? "Forget this computer" : `Remember with ${quickName}`}
              </button>
            </div>
            <p className="dim small">
              {QUICK_WHERE[v.quickMethod] ?? QUICK_WHERE.none} Only on this machine; the passphrase and recovery code keep working everywhere.{" "}
              {v.quickMethod === "touchid"
                ? "To change the passphrase or make a new recovery code, Touch ID alone shows it's you, never the password."
                : "Changing the passphrase or the recovery code still takes the passphrase or the recovery code."}
            </p>
          </section>

          <hr className="rule" />
          <section>
            <h3>
              <Key /> {s.needsNewPassphrase ? "Choose a new passphrase" : "Passphrase and recovery code"}
            </h3>
            {s.needsNewPassphrase ? (
              <p className="dim small">You unlocked with the recovery code. Set a passphrase you will remember.</p>
            ) : (
              <ProofPicker p={p} />
            )}
            <div className="row">
              <input className="input grow" type="password" placeholder="New passphrase (12+ characters)" value={pass} onChange={(e) => setPass(e.target.value)} />
              <input className="input grow" type="password" placeholder="Repeat" value={pass2} onChange={(e) => setPass2(e.target.value)} />
              <button className="btn" disabled={busy || jobRuns || !okPass || !proof} title={whyHeld} onClick={() => void changePass()}>
                Change passphrase
              </button>
            </div>
            {meter}
            {!s.needsNewPassphrase && (
              <div className="row" style={{ marginTop: 8 }}>
                <button className="btn" disabled={busy || jobRuns || !proof} title={whyHeld} onClick={() => void newCode()}>
                  New recovery code
                </button>
                <span className="dim small">For a lost code: a new one is shown once, and the old one stops working.</span>
              </div>
            )}
          </section>

          {v.unlocked && (
            <>
              <hr className="rule" />
              <section>
                <h3>
                  <ClockCounterClockwise /> Recent unlocks
                </h3>
                <p className="dim small">
                  Kept inside the vault, encrypted with the rest. Wrong tries are counted on the device they were made on, and show with its
                  next unlock.
                </p>
                {/* Read again on coming back from idle, which is an unlock too. */}
                <VaultLog key={String(idle)} seq={logSeq} />
              </section>
            </>
          )}

          <hr className="rule" />
          <section>
            <h3>
              <LockKeyOpen /> Decrypt
            </h3>
            <div className="row">
              <button className="btn" disabled={busy} onClick={() => void exportAll()}>
                Export decrypted copies…
              </button>
              {confirmRemove ? (
                <>
                  <span className="mono small" style={{ color: "var(--danger)" }}>
                    Everything is decrypted back in place and the vault is deleted.
                  </span>
                  <button className="btn sm danger" disabled={busy || jobRuns} title={whyHeld} onClick={() => void remove()}>
                    Yes, remove the vault
                  </button>
                  <button className="btn sm ghost" onClick={() => setConfirmRemove(false)}>
                    Cancel
                  </button>
                </>
              ) : (
                <button className="btn danger" disabled={busy || jobRuns} title={whyHeld} onClick={() => setConfirmRemove(true)}>
                  Remove vault…
                </button>
              )}
            </div>
            <p className="dim small">Export keeps the vault and writes readable copies elsewhere, e.g. to share a selection.</p>
          </section>
        </>
      )}
    </Modal>
  );
}

/** What the vault does by itself once nobody has touched the app for a while. */
function Away() {
  const away = useStore((s) => s.library?.settings?.away) ?? null;
  const keep = useStore((s) => s.keepSettings);
  // Typed freely, kept once it is a number of minutes.
  const [typed, setTyped] = useState(String(away?.after ?? 10));
  const minutes = (t: string) => Math.min(1440, Math.round(Number(t))) || 0;
  return (
    <section>
      <div className="sec-head">
        <h3>
          <Moon /> When you're away
        </h3>
        <div className="side-row">
          <Select
            compact
            title="What the vault does when you're away"
            value={away?.do ?? "no"}
            options={[
              { value: "no", label: "Stay unlocked" },
              { value: "idle", label: "Go idle" },
              { value: "lock", label: "Lock and close" },
            ]}
            onChange={(d) => keep({ away: d === "no" ? null : { ...away, do: d as AwaySetting["do"], after: minutes(typed) || 10 } })}
          />
          {away && (
            <label className="side-row small">
              after
              <input
                className="input mono away-minutes"
                type="number"
                min={1}
                max={1440}
                value={typed}
                onChange={(e) => {
                  setTyped(e.target.value);
                  const n = minutes(e.target.value);
                  if (n >= 1) keep({ away: { ...away, after: n } });
                }}
                onBlur={() => setTyped(String(away.after))}
              />
              minutes
            </label>
          )}
        </div>
      </div>
      <p className="dim small">
        Idle hides everything until you unlock it again, and what runs in Activity goes on. Lock and close ends it, and what runs stops. A video plays
        through once before its time counts. Kept with this library.
      </p>
      {away && (
        <label className="check side-row small">
          <input type="checkbox" checked={!!away.exceptBoards} onChange={(e) => keep({ away: { ...away, exceptBoards: e.target.checked } })} /> Exclude boards: no time counts while a board is open in its own window
        </label>
      )}
    </section>
  );
}

/** Where each platform keeps the key for quick unlock, and what lets it out. */
const QUICK_WHERE: Record<string, string> = {
  touchid: "Keeps the vault key in this Mac's Keychain, handed out only after Touch ID or your login password.",
  hello: "Keeps the vault key in a file in the app's data folder, sealed by Windows to your account and handed out only after Windows Hello.",
  none: "Keeps the vault key in a file only your user account can read, inside the app's data folder. Linux has no standard biometric prompt, so your login session is the only gate.",
};

/** The drive formats as people know them. */
const FORMATS: Record<string, string> = { msdos: "FAT32", exfat: "exFAT", apfs: "APFS", hfs: "Mac OS Extended" };

/** What a FAT32 drive means for a vault. */
function Fat32Note() {
  return (
    <div className="verdict unknown">
      <p className="small">
        <Warning /> This drive is FAT32. It stores no file of 4 GB or more, and an encrypted video close to that won't fit. It also looks
        for a file in a folder one entry at a time, so a big library is slow on it. A drive formatted exFAT, or APFS if it stays with
        Macs, suits a vault better. Formatting erases the drive: copy the library elsewhere first (Backup).
      </p>
    </div>
  );
}
