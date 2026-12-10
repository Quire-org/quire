import { useEffect, useState } from "react";
import { useStore } from "../store";
import { api } from "../lib/api";
import { Modal } from "../components/Modal";
import { formatBytes } from "../lib/format";
import { IS_MOBILE } from "../lib/platform";
import { useJobs } from "../lib/jobs";
import type { WipePlan } from "../lib/types";

/** The name a whole wipe gives the drive unless another is typed: nothing of whose it was. */
const NEUTRAL = "SD CARD";
/** What is typed to say yes. */
const SAY = "wipe";

type Kind = "vault" | "whole";

/**
 * Wiping the library's drive before it is given away (see wipe.rs): all but its vault, or the
 * whole of it. Only for a library that is a drive of its own, on a computer.
 */
export function WipeSection({ root }: { root: string }) {
  const [plan, setPlan] = useState<WipePlan | null>(null);
  const [asking, setAsking] = useState<Kind | null>(null);
  useEffect(() => {
    if (!IS_MOBILE) api.wipePlan(root).then(setPlan, () => setPlan(null));
  }, [root]);
  // A folder on a drive, or one of the computer's own: nothing to offer.
  if (IS_MOBILE || !plan || (plan.wholeRefused && plan.wholeRefused === plan.keepVaultRefused)) return null;
  const notInVault = !!plan.keepVaultRefused && plan.keepVaultRefused.includes("Encrypt");
  return (
    <>
      <hr className="rule" />
      <section>
        <h3>Before you give it away</h3>
        <p className="dim small">
          Deleting a file only forgets where it is: its bytes stay on the drive until something is written over them, and recovery tools find them. These write
          over them.
        </p>
        <div className="wipe-option">
          <div>
            <b>Wipe all but the vault</b>
            <p className="dim small">
              Keeps the vault and the library's own files. Deletes everything else on the drive, then writes random bytes over all its free space, where the
              pictures from before it became a vault still are.
            </p>
            {plan.keepVaultRefused && <p className="small warn-text">{plan.keepVaultRefused}</p>}
          </div>
          {notInVault ? (
            <button className="btn sm" onClick={() => useStore.getState().set({ driveOpen: false, vaultOpen: true })}>
              Open the vault
            </button>
          ) : (
            <button className="btn sm danger" disabled={!!plan.keepVaultRefused} onClick={() => setAsking("vault")}>
              Wipe all but the vault…
            </button>
          )}
        </div>
        <div className="wipe-option">
          <div>
            <b>Wipe the whole drive</b>
            <p className="dim small">
              Everything goes, the vault and the library too. It's formatted anew under a name you choose, every block written over with random bytes, then
              formatted again: empty, ready to sell.
            </p>
            {plan.wholeRefused && <p className="small warn-text">{plan.wholeRefused}</p>}
          </div>
          <button className="btn sm danger" disabled={!!plan.wholeRefused} onClick={() => setAsking("whole")}>
            Wipe the whole drive…
          </button>
        </div>
        <p className="faint small">
          One pass of random bytes is enough for flash. What no computer reaches through a card reader is a card's own spare blocks, the ones it set aside as
          they wore out: for a card that held something truly sensitive, only destroying it is certain.
        </p>
      </section>
      {asking && <WipeConfirm kind={asking} plan={plan} root={root} onClose={() => setAsking(null)} />}
    </>
  );
}

function WipeConfirm({ kind, plan, root, onClose }: { kind: Kind; plan: WipePlan; root: string; onClose: () => void }) {
  const [name, setName] = useState(NEUTRAL);
  const [said, setSaid] = useState("");
  const whole = kind === "whole";
  const used = plan.totalBytes - plan.freeBytes;
  const writes = whole ? plan.totalBytes : plan.freeBytes + plan.goneBytes;

  const go = async () => {
    // Nothing else at work on the library (an index, a backup, an import): it would lose its footing
    // as the library closes, or write to the drive as it is wiped.
    if (useJobs.getState().jobs.length) return void useStore.getState().toast("Something is still running in Activity: let it finish, or stop it, before wiping the drive.", "warn");
    onClose();
    const s = useStore.getState();
    // Closed and locked first: nothing of the library is written while its drive is wiped. Not
    // closed (something couldn't be saved, said): no wipe.
    if (!(await s.closeRoot())) return;
    await api.vaultLock().catch(() => {});
    try {
      const r = await api.wipeDrive(root, whole, name);
      const t = useStore.getState().toast;
      if (r.stopped) {
        t(whole ? "Stopped: the drive is formatted, but not all of it is written over yet. Wipe it again to finish." : "Stopped: not all of the free space is written over yet. Wipe it again to finish.", "warn");
      } else {
        t(whole ? `Wiped: the drive is empty, named ${r.mount.split(/[\\/]/).filter(Boolean).pop() ?? name}` : `Wiped all but the vault: ${r.deleted} file${r.deleted === 1 ? "" : "s"} deleted, ${formatBytes(r.written)} written over`, "ok");
      }
      if (r.left.length) t(`${r.left.length} couldn't be deleted, the system holding ${r.left.length === 1 ? "it" : "them"}: ${r.left.slice(0, 3).join(", ")}${r.left.length > 3 ? "…" : ""}`, "warn");
    } catch (e) {
      useStore.getState().toast(`The wipe stopped: ${String(e)}`, "error");
    }
    // The vault's library, open again (its passphrase asked for).
    if (!whole) void useStore.getState().openRoot(root);
  };

  return (
    <Modal title={whole ? "Wipe the whole drive" : "Wipe all but the vault"} onClose={onClose}>
      <div className="wipe-confirm">
        {whole ? (
          <p>
            Everything on <span className="mono">{plan.mount}</span> goes: the library, its vault, every file ({formatBytes(used)}). There is no undo.
          </p>
        ) : (
          <>
            <p>
              {plan.goneFiles ? (
                <>
                  Goes: {plan.goneFiles.toLocaleString("en-GB")} file{plan.goneFiles === 1 ? "" : "s"} ({formatBytes(plan.goneBytes)}) besides the vault,{" "}
                  <span className="mono">
                    {plan.goneTop.join(", ")}
                    {plan.goneMore ? ` and ${plan.goneMore} more` : ""}
                  </span>
                  .
                </>
              ) : (
                "Nothing besides the vault is left as a file: what goes is in the free space."
              )}
            </p>
            <p>
              Stays: <span className="mono">{plan.keptTop.join(", ")}</span>.
            </p>
            {plan.journaled && (
              <p className="small warn-text">
                This drive is {plan.fileSystem ?? "formatted"} with a record of its own changes, where names of deleted files can outlast this. Wiping it whole
                leaves nothing.
              </p>
            )}
          </>
        )}
        {whole && (
          <label className="wipe-field">
            <span className="label">Its name after</span>
            <input className="input" value={name} maxLength={11} onChange={(e) => setName(e.target.value)} />
          </label>
        )}
        <p className="dim small">
          About {formatBytes(writes)} to write: on a card that's typically a minute for every 1 to 2 GB. The library closes while it runs
          {whole ? "" : ", and opens again after"}. It shows in Activity, where it can be paused or stopped
          {whole ? "; stopped, the drive is formatted but not all written over" : ""}.
        </p>
        <label className="wipe-field">
          <span className="label">Type “{SAY}” to go ahead</span>
          <input className="input" value={said} onChange={(e) => setSaid(e.target.value)} autoFocus />
        </label>
        <div className="row">
          <span className="grow" />
          <button className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="btn danger" disabled={said.trim().toLowerCase() !== SAY} onClick={() => void go()}>
            {whole ? "Wipe the whole drive" : "Wipe all but the vault"}
          </button>
        </div>
      </div>
    </Modal>
  );
}
