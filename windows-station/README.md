# Recollect Scan for Windows

Recollect Scan sends the photos you scan on a Windows computer to your family's Recollect at recollect.family. It sits next to the clock and works on its own: scan a photo, and a minute later it is in Recollect.

It works with the **Plustek ePhoto Z300** photo scanner in two ways. You can use either one or both:

- **Scan folder:** you scan with Plustek's ePhoto app, which saves each scan into a folder. Recollect Scan sends everything saved there. Photos you copy into that folder are sent too, including folders of old scans.
- **Live scans:** Recollect Scan runs the scanner itself. Feed a photo and it scans, with no other app open.

## Set it up (about 15 minutes)

### 1. Install the Plustek scanner software

Open Plustek's page for the ePhoto Z300 and download the Windows installer:
https://plustek.com/us/products/film-photo-scanners/ephoto-z300/support.php

- If ePhoto is already on this computer, **uninstall it first** (Windows Settings, Apps), then install the new one. Plustek advises this.
- Plug in the scanner and follow Plustek's steps, including the calibration with the white sheet.

You need this even for live scans: it is what lets Windows talk to the scanner.

### 2. Make a station key

On recollect.family (phone or computer), open **Settings**, find **Scan station (Windows)**, type a name for this computer, and press **Make a scan station key**. Press **Copy**. Keep the page open: the key is shown only once.

### 3. Install Recollect Scan

1. Download **RecollectScanSetup.exe** from this project's **Releases** page on GitHub (on the project's main page, look for **Releases** on the right).
2. Open it. If Windows says "Windows protected your PC", click **More info**, then **Run anyway**. (The installer isn't signed with a paid certificate, so Windows doesn't recognize it yet.)
3. The installer walks you through:
   - **Step 1, Plustek software.** If it finds it, it says "Plustek software found". If not, there is a link to Plustek's page.
   - **How will you scan?** Tick the scan folder, live scans, or both.
   - **Scan folder.** The suggested one is `Pictures\Recollect Scans`. It is created if needed.
   - **Station key.** Paste the key. The installer checks it with Recollect right away.
4. Finish. Recollect Scan starts, and it starts again each time you sign in to Windows.

If the scan folder already has photos in it, Recollect Scan asks: **"Upload the N photos already here?"** Choose **Yes** to send your existing scans too, or **No** to send only new ones (the ones already there are left exactly where they are).

### 4. If you scan with ePhoto: point it at the scan folder

In ePhoto, set the auto-save folder (where it saves scans) to **the same folder you chose in the installer**. If the two folders don't match, nothing gets sent.

If you chose live scans, close ePhoto. Two programs can't use the scanner at the same time.

### 5. Pick a batch to scan into

On recollect.family, open the batch these photos belong to (for example "Grandma's shoebox") and turn on **Scan into this batch**. You can switch to another batch at any time, from your phone or a computer. Scans always go into the batch you picked last.

### 6. Scan

- **Scan folder:** scan with ePhoto as usual.
- **Live scans:** feed a photo into the scanner, face down. It scans by itself. Feed the next one when it's done.

Each photo that is sent moves into an **Uploaded** folder inside your scan folder. A file Recollect can't take (not a photo it understands) moves into **Not uploaded**. A file over 95 MB stays where it is, and the icon menu says it is too big.

## The icon next to the clock

Right-click the Recollect icon (you may need to click the ^ arrow next to the clock first). The menu shows:

- what it is doing ("Up to date", "Sending ...", "Scanner ready, feed a photo", "Scanning...")
- the last photo sent
- which batch scans go into
- **Settings...**: change the folder, how you scan, the scan quality (300 or 600 dpi; TIFF or JPEG), or the key
- **Get Plustek scanner software**
- **Pause sending** / **Resume sending**

A warning sign on the icon means something needs you. The menu says what:

| It says | What to do |
|---|---|
| Pick a batch to scan into on recollect.family | Open a batch on recollect.family and turn on **Scan into this batch**. Your scans wait on this computer until you do. |
| Recollect does not accept this station key any more | The key was turned off. Make a new one (step 2) and paste it in **Settings...** |
| Scanner not found | Check the scanner's cable and power. It carries on by itself once the scanner is back. |
| Close the Plustek ePhoto app | For live scans, ePhoto must be closed. |
| Sent the most photos allowed today | Recollect takes up to 500 photos a day from one key. Leave it running and the rest go tomorrow. |

## Photos in iCloud, OneDrive or Dropbox

The scan folder can be a folder that iCloud Drive, OneDrive or Dropbox keeps in sync, so photos added from a phone arrive in Recollect. The same guide is in the app (Settings, **Scan station (Windows)**, "Photos in iCloud, OneDrive or Dropbox?").

- Use a new folder inside the synced folder (for example `Recollect`), not the whole library. Sent photos are moved into `Uploaded` inside the scan folder, and a synced folder syncs that move. Don't use the **iCloud Photos** folder itself.
- The photos must be on this computer: iCloud Drive and OneDrive, right-click the folder, **Always keep on this device**; Dropbox, **Make available offline**.
- Sub-folders are included. When you pick the folder, the app asks whether to upload the photos already there. Photos are handled like scans of prints (SPEC slice MR).
- Windows only. The older PowerShell uploader (`web/public/recollect-uploader.ps1`) also works, but sends what is already in the folder without asking, ignores sub-folders and doesn't take HEIC.

## Good to know

- Photos are sent as they are. JPEG, PNG, TIFF and iPhone HEIC photos are sent unchanged; BMP files are sent as PNG (no loss).
- A photo is never sent twice from this computer, even if you rename or move it.
- One photo can be up to 95 MB. If a large print is too big as TIFF, scan it as JPEG.
- Your station key is stored encrypted for your Windows user (Windows DPAPI). It is never written anywhere in plain text, and it can only add photos to Recollect. It can't see or change anything else.
- Uninstall from Windows Settings, Apps, **Recollect Scan**. This removes the app, its settings and its key. Your scan folder and your photos stay.

## Check that it works (2 minutes each)

**Scan folder:** On recollect.family, turn on **Scan into this batch** for a test batch. Copy any JPEG photo into your scan folder. Within about 10 seconds it moves into the **Uploaded** folder, and the icon menu shows it as the last photo sent. Open the batch on recollect.family: the photo appears once the family's home computer has processed it.

**Live scans:** Close ePhoto. In **Settings...**, tick live scans. The icon menu says "Scanner ready, feed a photo". Feed a photo. The menu says "Scanning...", then a file named "Recollect scan (date)" appears in your scan folder and moves into **Uploaded**. Unplug the scanner: within a few seconds the menu says "Scanner not found". Plug it back in, and it says "Scanner ready" again.

## For developers

- `src/`: the app (C#, WinForms, .NET Framework 4.7.2, which is part of Windows 10 1803 and later, so nothing else needs installing). `Uploader.cs` watches the folder and sends to `/u/upload`. `Scanner.cs` runs the scanner through WIA 2.0 (Windows Image Acquisition Automation, `WIA.DeviceManager`). `Config.cs` keeps the settings, with the key encrypted by DPAPI. `TrayApp.cs` and `SettingsForm.cs` are the tray icon and the settings window.
- Why WIA and no TWAIN: Plustek doesn't document which interface its Z300 driver offers. Z300 owners report that other programs reach it through WIA once Plustek's software is installed, and that Plustek ships no separate TWAIN driver (NAPS2 issue 299 on GitHub). So live scans use WIA only. If the driver doesn't report a photo waiting in the feeder (WIA document-handling status), the app tries a scan every second and treats "no paper" as waiting, the same way the Linux scan loop (`scanstation/watch-scan.sh`) does.
- `installer/RecollectScan.iss`: Inno Setup 6 script. Installs per user (no administrator) into `%LOCALAPPDATA%\Programs\Recollect Scan`, adds a sign-in entry under `HKCU\...\Run`, and checks the key against `/u/check` with WinHTTP.
- Build: `dotnet build src/RecollectScan.csproj -c Release -o out`, then `iscc /DAppVersion=1.0.0 installer\RecollectScan.iss`. The project also builds on Linux and macOS (a compile check only).
- Release: the workflow `.github/workflows/windows-station.yml` builds on every change under `windows-station/`. Pushing a tag `win-v1.0.0` also makes a GitHub release with `RecollectScanSetup.exe` attached.
- Server side: `worker/src/stations.ts` (station keys, the batch each member scans into) and the `/u` routes in `worker/src/uploads.ts`.
