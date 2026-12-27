import { useState } from "react";
import { Copy, Fingerprint, LockKey } from "@phosphor-icons/react";
import { api } from "../lib/api";
import { strength } from "../lib/strength";
import { useStore } from "../store";
import { ProofPicker, useProof, VaultLog } from "../components/VaultProof";
import type { VaultProof } from "../lib/types";
import { lockNow } from "./lifecycle";

/**
 * Settings' Vault on a phone or tablet: locking it, Face ID, a new passphrase or recovery code (once
 * Face ID, the passphrase or the recovery code shows it's the owner, or right after unlocking with
 * the recovery code, a new passphrase) and the log of unlocks. Making a vault is for the computer.
 */
export function MobileVault() {
  const root = useStore((s) => s.root);
  const vault = useStore((s) => s.vault);
  const toast = useStore((s) => s.toast);
  /** Unlocked with the recovery code just now: that is the proof for a new passphrase (the backend remembers it, once). */
  const recovered = useStore((s) => s.needsNewPassphrase);
  const [busy, setBusy] = useState(false);
  const p = useProof(vault);
  const proof: VaultProof | null = recovered ? { by: "recovered" } : p.proof;
  const [pass, setPass] = useState("");
  const [pass2, setPass2] = useState("");
  // Kept in the store till it is ticked as saved: Settings stays on it meanwhile, Back too.
  const code = useStore((s) => (s.vaultCode && s.vaultCode.root === s.root ? s.vaultCode.code : null));
  const setCode = (c: string | null) => useStore.setState({ vaultCode: c && root ? { root, code: c } : null });
  const [saved, setSaved] = useState(false);
  const [logSeq, setLogSeq] = useState(0);
  if (!vault?.exists) return <p className="dim">This library has no vault. A library is encrypted on your computer, in Settings there.</p>;

  const run = async (f: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await f();
      if (root) useStore.setState({ vault: await api.vaultStatus(root) });
    } catch (e) {
      toast(String(e), "error");
    } finally {
      setBusy(false);
      setLogSeq((n) => n + 1);
    }
  };

  const st = strength(pass);
  const okPass = pass.length >= 12 && st.label !== "weak" && pass === pass2;

  if (code)
    return (
      <div className="m-settings-body">
        <p className="dim">The new recovery code. It is shown once and stored nowhere: write it down or put it in your password manager now. The old one no longer works.</p>
        <div className="code-box mono">{code}</div>
        <button className="btn" onClick={() => navigator.clipboard?.writeText(code).then(() => toast("Copied", "ok"))}>
          <Copy /> Copy
        </button>
        <label className="check">
          <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} /> I have saved this code somewhere safe
        </label>
        <button className="btn primary" disabled={!saved} onClick={() => setCode(null)}>
          Done
        </button>
      </div>
    );

  return (
    <div className="m-settings-body">
      <p className="dim">The vault locks by itself the moment Quire leaves the screen.</p>
      <button className="btn" disabled={busy} onClick={() => void run(lockNow)}>
        <LockKey /> Lock now
      </button>
      <hr className="rule" />
      <p className="dim">{vault.quickRemembered ? "Face ID opens this vault on this device. The key never leaves it." : "Open this vault with Face ID on this device instead of typing its passphrase."}</p>
      <button className="btn" disabled={busy} onClick={() => void run(() => (vault.quickRemembered ? api.vaultForget(root!) : api.vaultRemember()))}>
        <Fingerprint /> {vault.quickRemembered ? "Stop using Face ID" : "Use Face ID"}
      </button>
      {vault.unlocked && (
        <>
          <hr className="rule" />
          <h3>{recovered ? "Choose a new passphrase" : "Passphrase and recovery code"}</h3>
          {recovered ? <p className="dim small">You unlocked with the recovery code. Set a passphrase you will remember.</p> : <ProofPicker p={p} compact />}
          <input className="input" type="password" placeholder="New passphrase (12+ characters)" value={pass} onChange={(e) => setPass(e.target.value)} />
          <input className="input" type="password" placeholder="Repeat" value={pass2} onChange={(e) => setPass2(e.target.value)} />
          {pass && (
            <p className="dim small">
              {st.label} · {st.hint}
              {pass.length < 12 ? " · at least 12 characters" : pass2 && pass !== pass2 ? " · the two don't match" : ""}
            </p>
          )}
          <button
            className="btn"
            disabled={busy || !okPass || !proof}
            onClick={() =>
              void run(async () => {
                try {
                  await api.vaultChangePassphrase(proof!, pass);
                } catch (e) {
                  // The recovery unlock no longer stands in (ten minutes on): the usual proofs show instead.
                  if (proof!.by === "recovered") useStore.setState({ needsNewPassphrase: false });
                  throw e;
                }
                toast("Passphrase changed", "ok");
                useStore.setState({ needsNewPassphrase: false });
                setPass("");
                setPass2("");
                p.clear();
              })
            }
          >
            Change passphrase
          </button>
          {!recovered && (
            <button
              className="btn"
              disabled={busy || !proof}
              onClick={() =>
                void run(async () => {
                  setCode(await api.vaultNewRecoveryCode(proof!));
                  setSaved(false);
                  p.clear();
                })
              }
            >
              New recovery code
            </button>
          )}
          <hr className="rule" />
          <h3>Recent unlocks</h3>
          <p className="dim small">Kept inside the vault, encrypted. Wrong tries show with that device's next unlock.</p>
          <VaultLog seq={logSeq} />
        </>
      )}
    </div>
  );
}
