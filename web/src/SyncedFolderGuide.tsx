// Issue #21: how to point the Windows folder uploader at a folder that iCloud, OneDrive or Dropbox keeps in sync.

/** Collapsible help next to the folder uploader setup (Settings, and the batch's upload section). */
export function SyncedFolderGuide() {
  return (
    <details className="more syncguide">
      <summary>Photos in iCloud, OneDrive or Dropbox?</summary>
      <p className="hint">
        The uploader on a Windows computer can watch a folder that one of these keeps in sync, so photos you add from your phone arrive in Recollect by themselves.
        They are handled like scans of prints (no camera details are read).
      </p>
      <ol className="steps">
        <li>Make a new folder inside your cloud folder, for example <strong>Recollect</strong>. Put the photos you want sent there (from your phone's Files or Photos app, or by copying).</li>
        <li>Make sure the photos are really on this computer (see below).</li>
        <li>In the uploader, pick that folder as the scan folder. Recollect Scan (<strong>Settings…</strong> in its icon menu) also looks inside sub-folders.</li>
      </ol>
      <ul className="steps">
        <li>
          <strong>iCloud for Windows.</strong> Use a folder inside <strong>iCloud Drive</strong> (File Explorer, left side). Right-click the folder and choose <strong>Always keep on this device</strong>.
          Don't pick the <strong>iCloud Photos</strong> folder itself: sent photos get moved out of place there.
        </li>
        <li>
          <strong>OneDrive.</strong> Use a folder inside <strong>OneDrive</strong> (File Explorer, left side). Right-click it and choose <strong>Always keep on this device</strong>, so Files On-Demand doesn't leave photos online-only.
        </li>
        <li>
          <strong>Dropbox.</strong> Use a folder inside <strong>Dropbox</strong>. If it shows a cloud icon, right-click it and choose <strong>Make available offline</strong>.
        </li>
      </ul>
      <p className="hint">
        What it does: a photo is sent once it stops changing, then moved into an <strong>Uploaded</strong> folder inside yours. The move syncs, so it moves in the cloud too; nothing is deleted.
        Recollect Scan asks "Upload the N photos already here?" the first time you pick a folder; the older PowerShell uploader sends what is already there without asking, and only looks at the folder itself, not sub-folders.
        Recollect takes JPEG, PNG and TIFF (and iPhone HEIC through Recollect Scan), up to 95 MB each. Windows only for now.
      </p>
    </details>
  );
}
