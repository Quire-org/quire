import { useEffect, useState } from "react";
import { Fingerprint, Key, LockKey } from "@phosphor-icons/react";
import { api } from "../lib/api";
import { sayWrongTries, useStore } from "../store";
import { opened as vaultOpened, useLock } from "./lifecycle";

/** The vault, opened again after the app came back: everything is as it was left. */
export function MobileLock() {
  const root = useStore((s) => s.root);
  const vault = useStore((s) => s.vault);
  const toast = useStore((s) => s.toast);
  const [secret, setSecret] = useState("");
  const [recovery, setRecovery] = useState(false);
  const [busy, setBusy] = useState(false);
  const quick = !!vault?.quickRemembered;

  /** Open again, with the wrong tries made on this device since the last unlock said. */
  const opened = async (wrong: number) => {
    sayWrongTries(wrong);
    if (root) useStore.setState({ vault: await api.vaultStatus(root).catch(() => vault) });
    await vaultOpened();
  };
  const face = async () => {
    if (!root || busy) return;
    setBusy(true);
    try {
      await opened(await api.vaultUnlockQuick(root));
    } catch (e) {
      toast(String(e), "error");
    } finally {
      setBusy(false);
    }
  };
  const typed = async () => {
    const said = secret.trim();
    if (!root || busy || !said) return;
    setBusy(true);
    try {
      const wrong = recovery ? await api.vaultUnlockRecovery(root, said) : await api.vaultUnlock(root, said);
      setSecret("");
      await opened(wrong);
      // The passphrase is forgotten, as the recovery code was needed: a new one is chosen now, in Settings' Vault.
      if (recovery) useStore.getState().set({ needsNewPassphrase: true, settingsOpen: true, vaultOpen: true });
    } catch (e) {
      toast(String(e), "error");
    } finally {
      setBusy(false);
    }
  };

  // Face ID as soon as the app is back on the screen, once: it can't be answered any sooner.
  const cameBack = useLock((l) => l.cameBack);
  useEffect(() => {
    if (!cameBack) return;
    useLock.setState({ cameBack: false });
    if (quick) void face();
    // As it comes back only (quick and face are this render's).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cameBack]);

  return (
    // A layer: a tablet's keyboard types here, and nothing behind it hears its keys.
    <div className="m-lock" role="dialog" aria-label="Vault locked" data-layer="">
      <LockKey size={32} />
      <h1 className="m-title">Vault locked</h1>
      {quick && (
        <button className="btn primary" disabled={busy} onClick={() => void face()}>
          <Fingerprint /> Unlock with Face ID
        </button>
      )}
      <form
        className="m-lock-form"
        onSubmit={(e) => {
          e.preventDefault();
          void typed();
        }}
      >
        <input
          // Typed into at once when Face ID isn't offered, or the recovery code was asked for.
          key={recovery ? "code" : "passphrase"}
          autoFocus={!quick || recovery}
          className="input mono"
          type={recovery ? "text" : "password"}
          autoComplete="off"
          autoCapitalize={recovery ? "characters" : "off"}
          placeholder={recovery ? "Recovery code" : "Passphrase"}
          aria-label={recovery ? "Recovery code" : "Passphrase"}
          value={secret}
          onChange={(e) => setSecret(e.target.value)}
        />
        <button className={`btn ${quick ? "" : "primary"}`} type="submit" disabled={busy || !secret.trim()}>
          Unlock
        </button>
      </form>
      <button
        className="btn sm ghost"
        onClick={() => {
          setRecovery((r) => !r);
          setSecret("");
        }}
      >
        <Key /> {recovery ? "Use the passphrase instead" : "Use the recovery code"}
      </button>
      {recovery && <p className="dim small">After unlocking with the recovery code you choose a new passphrase.</p>}
    </div>
  );
}
