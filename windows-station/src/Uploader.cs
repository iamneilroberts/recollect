using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Threading;

namespace RecollectScan
{
    /// <summary>Watches the scan folder (and its subfolders) and sends each finished photo to Recollect. Sent photos
    /// move into "Uploaded", refused ones into "Not uploaded", keeping their subfolder. This is the only upload path:
    /// the app's own scans (Scanner) are saved into the same folder and sent from here.</summary>
    public class Uploader
    {
        public const string SentDir = "Uploaded", NotSentDir = "Not uploaded";
        public const long MaxBytes = 95_000_000;   // what Recollect takes in one file
        public const string ScanPrefix = "Recollect scan ";  // the app's own scans, sent even when UseFolder is off
        static readonly HashSet<string> Exts = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { ".jpg", ".jpeg", ".png", ".tif", ".tiff", ".heic", ".bmp" };

        public enum State { Idle, Working, NeedsBatch, KeyBroken, Problem }
        public event Action Changed;
        public State Now { get; private set; }
        public string Message { get; private set; }
        public string LastSent { get; private set; }   // "10:32  scan 3.tif"
        public string BatchTitle { get; private set; }

        readonly Func<Config> config;
        readonly Ledger ledger = new Ledger("sent.txt");
        readonly Ledger setAside = new Ledger("set-aside.txt");
        readonly Dictionary<string, string> tooBig = new Dictionary<string, string>();  // path -> signature; kept in place until it changes
        readonly Dictionary<string, string> seen = new Dictionary<string, string>();   // path -> size|time; sent once it stops changing
        readonly Dictionary<string, int> fails = new Dictionary<string, int>();
        readonly Dictionary<string, DateTime> notBefore = new Dictionary<string, DateTime>();
        DateTime holdAll = DateTime.MinValue;   // after "pick a batch", "daily cap", or a broken key: wait before trying again
        string brokenKey;                        // the key Recollect refused; nothing is sent until it changes
        Thread thread;
        volatile bool stop;

        public Uploader(Func<Config> config) { this.config = config; Message = "Starting…"; }

        public void Start()
        {
            thread = new Thread(Loop) { IsBackground = true, Name = "uploader" };
            thread.Start();
        }

        public void Stop() { stop = true; }

        /// <summary>Settings changed: try right away.</summary>
        public void Poke() { holdAll = DateTime.MinValue; brokenKey = null; lock (notBefore) notBefore.Clear(); }

        void Set(State s, string msg)
        {
            if (Now == s && Message == msg) return;
            Now = s; Message = msg;
            Log.Write(msg);
            var h = Changed; if (h != null) h();
        }

        void Loop()
        {
            while (!stop)
            {
                try { Tick(); }
                catch (Exception e) { Set(State.Problem, "Something went wrong: " + e.Message); }
                Thread.Sleep(3000);
            }
        }

        /// <summary>Photos in the folder that this app would send: subfolders included, not Uploaded / Not uploaded,
        /// not hidden or temporary files.</summary>
        public static IEnumerable<FileInfo> Candidates(string folder, bool useFolder)
        {
            var root = new DirectoryInfo(folder);
            if (!root.Exists) yield break;
            var dirs = new Stack<DirectoryInfo>();
            dirs.Push(root);
            while (dirs.Count > 0)
            {
                var d = dirs.Pop();
                FileSystemInfo[] items;
                try { items = d.GetFileSystemInfos(); } catch { continue; }
                foreach (var i in items)
                {
                    if ((i.Attributes & (FileAttributes.Hidden | FileAttributes.System)) != 0 || i.Name.StartsWith(".") || i.Name.StartsWith("~")) continue;
                    var sub = i as DirectoryInfo;
                    if (sub != null)
                    {
                        bool ours = d.FullName == root.FullName && (sub.Name.Equals(SentDir, StringComparison.OrdinalIgnoreCase) || sub.Name.Equals(NotSentDir, StringComparison.OrdinalIgnoreCase));
                        if (!ours && (sub.Attributes & FileAttributes.ReparsePoint) == 0) dirs.Push(sub);
                    }
                    else if (Exts.Contains(i.Extension) && (useFolder || i.Name.StartsWith(ScanPrefix))) yield return (FileInfo)i;
                }
            }
        }

        void Tick()
        {
            var c = config();
            if (c.Paused) { Set(State.Idle, "Paused"); return; }
            var key = c.Key;
            if (key == null) { Set(State.KeyBroken, "No station key yet. Open Settings and paste one."); return; }
            if (key == brokenKey || DateTime.Now < holdAll) return;
            // no batch chosen: ask (a small call) instead of sending a big file just to hear "pick a batch" again
            if (Now == State.NeedsBatch) { RefreshBatch(); if (BatchTitle == null) { holdAll = DateTime.Now.AddSeconds(20); return; } }
            if (string.IsNullOrEmpty(c.Folder) || !Directory.Exists(c.Folder)) { Set(State.Problem, "The scan folder is missing: " + c.Folder); return; }
            if (c.UseFolder && !c.ExistingDecided) return;  // waiting for "upload the photos already here?"

            var waiting = 0;
            var files = Candidates(c.Folder, c.UseFolder).ToList();
            lock (notBefore)  // forget files that were moved or deleted while waiting for a retry
            {
                var here = new HashSet<string>(files.Select(f => f.FullName));
                foreach (var gone in notBefore.Keys.Where(p => !here.Contains(p)).ToList()) { notBefore.Remove(gone); fails.Remove(gone); }
            }
            foreach (var gone in tooBig.Keys.Where(p => !files.Any(f => f.FullName == p && Ledger.Signature(f) == tooBig[p])).ToList()) tooBig.Remove(gone);
            foreach (var f in files)
            {
                if (stop || config().Paused) return;
                if (tooBig.ContainsKey(f.FullName) || setAside.Has(Ledger.Signature(f))) continue;  // left where they are
                var sig = f.Length + "|" + f.LastWriteTimeUtc.Ticks;
                string last;
                if (!seen.TryGetValue(f.FullName, out last) || last != sig) { seen[f.FullName] = sig; waiting++; continue; }  // new, or still being written
                DateTime nb;
                lock (notBefore) if (notBefore.TryGetValue(f.FullName, out nb) && DateTime.Now < nb) { waiting++; continue; }
                if (!Send(c, key, f)) return;
                if (DateTime.Now < holdAll) return;
            }
            // "pick a batch" stays up until Recollect has a batch (RefreshBatch) or a photo goes through
            int retrying;
            lock (notBefore) retrying = notBefore.Count;
            if (waiting == 0 && retrying == 0 && tooBig.Count == 0 && Now != State.NeedsBatch)
                Set(State.Idle, BatchTitle != null ? "Up to date. Scans go into \"" + BatchTitle + "\"" : "Up to date");
        }

        /// <summary>One file. False: stop this round (the key or the batch needs fixing first).</summary>
        bool Send(Config c, string key, FileInfo f)
        {
            // still being written by the scanner app: it is opened exclusively only once it is done
            try { using (new FileStream(f.FullName, FileMode.Open, FileAccess.Read, FileShare.None)) { } }
            catch (IOException) { return true; }
            catch (UnauthorizedAccessException) { return true; }

            if (f.Extension.Equals(".heic", StringComparison.OrdinalIgnoreCase))
            {
                MoveInto(c.Folder, f, NotSentDir);
                Log.Write("Not sent (HEIC phone photos can't be sent from the scan station yet): " + f.Name);
                return true;
            }
            if (f.Length > MaxBytes) { TooBig(f); return true; }
            var hash = Ledger.Hash(f.FullName);
            if (ledger.Has(hash))
            {
                MoveInto(c.Folder, f, SentDir);
                Log.Write("Already sent before (same photo), moved to Uploaded: " + f.Name);
                return true;
            }

            Set(State.Working, "Sending " + f.Name + "…");
            string temp = null, name = f.Name;
            try
            {
                if (f.Extension.Equals(".bmp", StringComparison.OrdinalIgnoreCase))
                {
                    // Recollect takes JPEG, PNG and TIFF; PNG keeps every pixel of a BMP
                    temp = Path.Combine(Path.GetTempPath(), "recollect-" + Guid.NewGuid().ToString("N") + ".png");
                    using (var img = Image.FromFile(f.FullName)) img.Save(temp, ImageFormat.Png);
                    name = Path.GetFileNameWithoutExtension(f.Name) + ".png";
                    if (new FileInfo(temp).Length > MaxBytes) { TooBig(f); return true; }
                }
                var r = Api.Upload(key, temp ?? f.FullName, name, f.LastWriteTimeUtc);
                return Handle(c, key, f, hash, r);
            }
            finally { if (temp != null) try { File.Delete(temp); } catch { } }
        }

        bool Handle(Config c, string key, FileInfo f, string hash, Api.Result r)
        {
            if (r.Ok)
            {
                ledger.Add(hash);
                MoveInto(c.Folder, f, SentDir);
                fails.Remove(f.FullName);
                lock (notBefore) notBefore.Remove(f.FullName);
                LastSent = DateTime.Now.ToString("HH:mm") + "  " + f.Name;
                Set(State.Working, "Sent " + f.Name);
                return true;
            }
            switch (r.Code)
            {
                case 401:
                    brokenKey = key;
                    Set(State.KeyBroken, "Recollect does not accept this station key any more. Make a new one in Recollect (Settings) and paste it here.");
                    return false;
                case 409: // no batch chosen
                    holdAll = DateTime.Now.AddSeconds(20);
                    Set(State.NeedsBatch, r.Error ?? "Pick a batch to scan into on recollect.family");
                    return false;
                case 413:
                    TooBig(f);
                    return true;
                case 415:
                    MoveInto(c.Folder, f, NotSentDir);
                    Set(State.Problem, "Not sent: " + f.Name + " (" + r.Error + "). Moved to \"Not uploaded\".");
                    return true;
                case 429:
                    holdAll = DateTime.Now.AddMinutes(15);
                    Set(State.Problem, "Sent the most photos allowed today. The rest go tomorrow (leave this running).");
                    return false;
                default:
                    int n;
                    fails.TryGetValue(f.FullName, out n);
                    fails[f.FullName] = ++n;
                    var wait = Math.Min(300, Math.Pow(2, n));
                    lock (notBefore) notBefore[f.FullName] = DateTime.Now.AddSeconds(wait);
                    Set(State.Problem, "Not sent yet: " + r.Error + ". Trying again in " + wait + " seconds.");
                    return r.Code != 0 && !(r.Code >= 300 && r.Code < 400);  // offline or not set up: stop this round
            }
        }

        /// <summary>A file over Recollect's limit stays where it is, and the tray says so, until it changes.</summary>
        void TooBig(FileInfo f)
        {
            tooBig[f.FullName] = Ledger.Signature(f);
            Set(State.Problem, "Too big to send (over 95 MB): " + f.Name + ". It stays in the scan folder. Scan it again as JPEG or at a lower setting.");
        }

        /// <summary>Moves a file into Uploaded or Not uploaded, keeping its subfolder and adding (2), (3)... if the name is taken.</summary>
        public static string MoveInto(string root, FileInfo f, string sub)
        {
            var rel = f.DirectoryName.Length > root.TrimEnd('\\', '/').Length ? f.DirectoryName.Substring(root.TrimEnd('\\', '/').Length).TrimStart('\\', '/') : "";
            var dir = Path.Combine(root, sub, rel);
            Directory.CreateDirectory(dir);
            var dest = Path.Combine(dir, f.Name);
            for (var n = 2; File.Exists(dest); n++) dest = Path.Combine(dir, Path.GetFileNameWithoutExtension(f.Name) + " (" + n + ")" + f.Extension);
            File.Move(f.FullName, dest);
            return dest;
        }

        /// <summary>Asks Recollect which batch scans go into (for the tray).</summary>
        public void RefreshBatch()
        {
            var key = config().Key;
            if (key == null) return;
            var r = Api.Check(key);
            if (r.Ok)
            {
                BatchTitle = r.BatchTitle;
                if (r.BatchTitle == null && Now == State.NeedsBatch) return;
                if (r.BatchTitle == null) Set(State.NeedsBatch, "Pick a batch to scan into on recollect.family");
                else if (Now == State.NeedsBatch) { holdAll = DateTime.MinValue; Set(State.Idle, "Scans go into \"" + r.BatchTitle + "\""); }
            }
            else if (r.Code == 401) { brokenKey = key; Set(State.KeyBroken, "Recollect does not accept this station key any more. Make a new one in Recollect (Settings) and paste it here."); }
        }

        /// <summary>For the first-run question: how many photos are already in the folder.</summary>
        public static int CountExisting(string folder) { return Candidates(folder, true).Count(); }

        /// <summary>"Don't upload the ones already here": remember them as sent so they are left alone.</summary>
        public void SetAsideExisting(string folder)
        {
            foreach (var f in Candidates(folder, true).ToList()) setAside.Add(Ledger.Signature(f));
        }
    }
}
