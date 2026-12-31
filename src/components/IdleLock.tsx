import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Fingerprint, Key, LockKey } from "@phosphor-icons/react";
import { overall, useActivity } from "../lib/activity";
import { lockPlace } from "../lib/covered";
import { comeBack, lockBehind, useIdle } from "../idle";
import { useStore } from "../store";
import { quickName } from "./VaultProof";

/** All that shows while the vault is idle. */
export function IdleLock() {
  const on = useIdle((i) => i.on);
  return on ? createPortal(<Lock />, lockPlace()) : null;
}

function Lock() {
  const jobs = useActivity();
  const quick = useStore((s) => (s.vault?.quickRemembered ? s.vault.quickMethod : null));
  const [secret, setSecret] = useState("");
  const [recovery, setRecovery] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const running = jobs.length > 0;

  // A minute after the last one, as one may start the next (faces after the tag index); tried again when something couldn't be saved.
  useEffect(() => {
    if (running) return;
    const t = setInterval(() => void lockBehind(), 60_000);
    return () => clearInterval(t);
  }, [running]);

  const unlock = async (by: "passphrase" | "recovery" | "device") => {
    if (busy) return;
    setBusy(true);
    setProblem("");
    try {
      await comeBack(by, secret.trim());
    } catch (e) {
      setProblem(String(e));
    } finally {
      setBusy(false);
    }
  };

  // How much runs and how far it is, not what: a title may name a file.
  const share = overall(jobs);
  const paused = running && jobs.every((j) => j.paused);
  const state = !running ? "Nothing is running" : `${jobs.length === 1 ? "1 activity" : `${jobs.length} activities`} ${paused ? "paused" : "still running"}${share == null ? "" : ` · ${Math.floor(share * 100)}%`}`;

  return (
    <div className="idle-lock" role="dialog" aria-modal="true" aria-label="Vault idle">
      <LockKey size={32} />
      <h1>Vault idle</h1>
      <p className="mono small dim">{state}</p>
      {quick && (
        <button className="btn primary" disabled={busy} onClick={() => void unlock("device")}>
          <Fingerprint /> Unlock {quick === "none" ? "(remembered on this computer)" : `with ${quickName(quick)}`}
        </button>
      )}
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          if (secret.trim()) void unlock(recovery ? "recovery" : "passphrase");
        }}
      >
        <input
          key={recovery ? "code" : "passphrase"}
          autoFocus
          className="input grow mono"
          type={recovery ? "text" : "password"}
          autoComplete="off"
          placeholder={recovery ? "Recovery code (XXXX-XXXX-…)" : "Passphrase"}
          aria-label={recovery ? "Recovery code" : "Passphrase"}
          value={secret}
          onChange={(e) => setSecret(e.target.value)}
        />
        <button className={`btn ${quick ? "" : "primary"}`} type="submit" disabled={busy || !secret.trim()}>
          Unlock
        </button>
      </form>
      {problem && (
        <p className="small idle-problem" role="alert">
          {problem}
        </p>
      )}
      <button
        className="btn sm ghost"
        onClick={() => {
          setRecovery((r) => !r);
          setSecret("");
          setProblem("");
        }}
      >
        <Key /> {recovery ? "Use the passphrase instead" : "Forgot it? Use the recovery code"}
      </button>
    </div>
  );
}
