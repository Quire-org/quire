import { useEffect, useState } from "react";
import { Desktop, DeviceMobile, DeviceTablet, Warning } from "@phosphor-icons/react";
import { api } from "../lib/api";
import { formatAgo, formatDate } from "../lib/format";
import type { VaultEvent, VaultProof, VaultStatus } from "../lib/types";

/** What this device's quick unlock is called. */
export function quickName(method: string | undefined): string {
  return method === "touchid" ? "Touch ID" : method === "faceid" ? "Face ID" : method === "hello" ? "Windows Hello" : "this computer";
}

type Way = "device" | "passphrase" | "recovery";

/**
 * How the person shows the open vault is theirs before its passphrase or recovery code changes: the
 * passphrase, the recovery code, or this device's Touch ID / Face ID when it remembers the vault (the
 * one picked first then, as it is how they get in). Touch ID or Face ID alone, never the login
 * password or the passcode, so not Windows Hello nor a Linux computer (`quickProves`). Null until
 * what it needs is typed.
 */
export function useProof(v: VaultStatus | null) {
  const device = !!v?.quickProves;
  const [way, setWay] = useState<Way>(device ? "device" : "passphrase");
  const [secret, setSecret] = useState("");
  // Remembered or forgotten here meanwhile (or the status came after the first look): picked afresh.
  useEffect(() => {
    setWay(device ? "device" : "passphrase");
    setSecret("");
  }, [device]);
  const proof: VaultProof | null = way === "device" ? { by: "device" } : secret ? { by: way, secret } : null;
  const ways: [Way, string][] = [
    ...(device ? [["device", quickName(v?.quickMethod)] as [Way, string]] : []),
    ["passphrase", "Passphrase"],
    ...(v?.hasRecovery ? [["recovery", "Recovery code"] as [Way, string]] : []),
  ];
  return { way, setWay, secret, setSecret, proof, ways, clear: () => setSecret("") };
}

/** The choice of how, and what it needs typed. */
export function ProofPicker({ p, compact }: { p: ReturnType<typeof useProof>; compact?: boolean }) {
  return (
    <div className={`vault-proof${compact ? " compact" : ""}`}>
      <span className="dim small">Show it's you with</span>
      <div className="chips" role="radiogroup" aria-label="Show it's you with">
        {p.ways.map(([w, label]) => (
          <button
            key={w}
            role="radio"
            aria-checked={p.way === w}
            className={`btn sm ${p.way === w ? "active" : ""}`}
            onClick={() => {
              p.setWay(w);
              p.clear();
            }}
          >
            {label}
          </button>
        ))}
      </div>
      {p.way !== "device" && (
        <input
          className="input grow"
          type="password"
          autoComplete="off"
          placeholder={p.way === "passphrase" ? "Current passphrase" : "Recovery code"}
          aria-label={p.way === "passphrase" ? "Current passphrase" : "Recovery code"}
          value={p.secret}
          onChange={(e) => p.setSecret(e.target.value)}
        />
      )}
    </div>
  );
}

const SHOWN = 5;

/** The vault's log of who got in, newest first: five, then five more at a time. `seq` reloads it. */
export function VaultLog({ seq }: { seq: number }) {
  const [log, setLog] = useState<VaultEvent[] | string | null>(null);
  const [shown, setShown] = useState(SHOWN);
  useEffect(() => {
    let live = true;
    api.vaultUnlocks().then(
      (l) => live && setLog(l),
      (e) => live && setLog(String(e)),
    );
    return () => {
      live = false;
    };
  }, [seq]);
  if (!log) return null;
  if (typeof log === "string") return <p className="small warn-text">{log.charAt(0).toUpperCase() + log.slice(1)}. The next unlock begins it again.</p>;
  if (!log.length) return <p className="dim small">Nothing yet: each unlock is noted here from now on.</p>;
  return (
    <>
      <ol className="vault-log">
        {log.slice(0, shown).map((e, i) => (
          <li key={`${e.at}-${i}`}>
            <span className="vault-log-icon" aria-hidden>
              {e.kind === "iphone" ? <DeviceMobile /> : e.kind === "ipad" ? <DeviceTablet /> : <Desktop />}
            </span>
            <span className="vault-log-what">
              <span>
                {WHAT[e.what] + byWords(e)}
              </span>
              <span className="dim small ellipsis">{e.device}</span>
              {!!e.wrongBefore && (
                <span className="vault-log-wrong small">
                  <Warning /> {e.wrongBefore} wrong {e.wrongBefore === 1 ? "try" : "tries"} on this device before
                </span>
              )}
            </span>
            <time className="dim small mono" dateTime={new Date(e.at).toISOString()} title={formatDate(e.at)}>
              {formatAgo(e.at)}
            </time>
          </li>
        ))}
      </ol>
      {log.length > shown && (
        <button className="btn sm ghost" onClick={() => setShown((n) => n + SHOWN)}>
          Show more ({log.length - shown})
        </button>
      )}
    </>
  );
}

const WHAT: Record<VaultEvent["what"], string> = { unlock: "Unlocked", passphrase: "Passphrase changed", "recovery-code": "New recovery code" };

/** How: "with Touch ID" (" 5 times with Face ID") for an unlock; "after the old passphrase" for what was changed. */
function byWords(e: VaultEvent): string {
  const unlock = e.what === "unlock";
  const how = e.by === "passphrase" ? (unlock ? "the passphrase" : "the old passphrase") : e.by === "recovery" ? "the recovery code" : quickName(e.how);
  return unlock ? `${(e.times ?? 1) > 1 ? ` ${e.times} times` : ""} with ${how}` : `, after ${how}`;
}
