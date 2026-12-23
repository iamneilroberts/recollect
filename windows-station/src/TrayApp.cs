using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Threading;
using System.Windows.Forms;

namespace RecollectScan
{
    /// <summary>The tray icon: what is happening, the last upload, problems, and the menu.</summary>
    public class TrayApp : ApplicationContext
    {
        volatile Config cfg;
        readonly NotifyIcon icon;
        readonly Control ui = new Control();   // to run status updates on the UI thread
        readonly Uploader up;
        readonly Scanner scanner;
        readonly ToolStripMenuItem upItem, scanItem, lastItem, batchItem, pauseItem;
        readonly System.Windows.Forms.Timer refresh = new System.Windows.Forms.Timer { Interval = 60_000 };
        string lastBalloon;
        bool settingsOpen;

        public TrayApp()
        {
            cfg = Config.Load();
            ui.CreateControl();
            var h = ui.Handle;  // make the handle now, on this thread

            upItem = new ToolStripMenuItem("Starting…") { Enabled = false };
            scanItem = new ToolStripMenuItem("") { Enabled = false };
            lastItem = new ToolStripMenuItem("Nothing sent yet") { Enabled = false };
            batchItem = new ToolStripMenuItem("Pick a batch on recollect.family", null, (s, e) => Open(Config.Site));
            pauseItem = new ToolStripMenuItem("Pause sending", null, (s, e) => TogglePause());
            var menu = new ContextMenuStrip();
            menu.Items.AddRange(new ToolStripItem[] {
                upItem, scanItem, lastItem, new ToolStripSeparator(),
                batchItem,
                new ToolStripMenuItem("Open scan folder", null, (s, e) => { if (Directory.Exists(cfg.Folder)) Open(cfg.Folder); }),
                new ToolStripMenuItem("Settings…", null, (s, e) => ShowSettings()),
                new ToolStripMenuItem("Get Plustek scanner software", null, (s, e) => Open(Config.PlustekPage)),
                new ToolStripMenuItem("Show the log", null, (s, e) => Open(Log.Folder)),
                pauseItem, new ToolStripSeparator(),
                new ToolStripMenuItem("Quit", null, (s, e) => Quit()),
            });
            icon = new NotifyIcon { Icon = SystemIcons.Application, ContextMenuStrip = menu, Text = "Recollect Scan", Visible = true };
            icon.DoubleClick += (s, e) => ShowSettings();

            up = new Uploader(() => cfg);
            scanner = new Scanner(() => cfg);
            up.Changed += () => OnUi(Show);
            scanner.Changed += () => OnUi(Show);
            refresh.Tick += (s, e) => Background(up.RefreshBatch);
            refresh.Start();

            if (cfg.Key == null || string.IsNullOrEmpty(cfg.Folder)) ShowSettings();
            AskAboutExisting();
            up.Start();
            scanner.Start();
            Background(up.RefreshBatch);
            Show();
        }

        void OnUi(Action a) { try { if (ui.IsHandleCreated) ui.BeginInvoke(a); } catch (InvalidOperationException) { } }
        static void Background(Action a) { ThreadPool.QueueUserWorkItem(_ => { try { a(); } catch (Exception e) { Log.Write("Error: " + e.Message); } }); }
        static void Open(string target) { try { Process.Start(new ProcessStartInfo(target) { UseShellExecute = true }); } catch { } }

        void Show()
        {
            var c = cfg;
            upItem.Text = c.Paused ? "Paused" : up.Message;
            scanItem.Visible = c.LiveScan;
            scanItem.Text = scanner.Message;
            lastItem.Text = up.LastSent != null ? "Last sent: " + up.LastSent : "Nothing sent yet";
            batchItem.Text = up.BatchTitle != null ? "Scanning into \"" + up.BatchTitle + "\" (change on recollect.family)" : "Pick a batch on recollect.family";
            pauseItem.Text = c.Paused ? "Resume sending" : "Pause sending";

            var needsYou = up.Now == Uploader.State.NeedsBatch || up.Now == Uploader.State.KeyBroken || up.Now == Uploader.State.Problem
                || c.LiveScan && (scanner.Now == Scanner.State.NotFound || scanner.Now == Scanner.State.Problem);
            icon.Icon = needsYou ? SystemIcons.Warning : SystemIcons.Application;
            var tip = "Recollect Scan: " + (c.LiveScan && scanner.Now != Scanner.State.Ready ? scanner.Message : up.Message);
            icon.Text = tip.Length > 63 ? tip.Substring(0, 60) + "…" : tip;

            // a balloon once for each new thing that needs her
            string say = null;
            if (up.Now == Uploader.State.NeedsBatch || up.Now == Uploader.State.KeyBroken || up.Now == Uploader.State.Problem) say = up.Message;
            else if (c.LiveScan && scanner.Now == Scanner.State.Problem) say = scanner.Message;
            if (say != null && say != lastBalloon) icon.ShowBalloonTip(8000, "Recollect Scan", say, ToolTipIcon.Warning);
            lastBalloon = say;
        }

        void TogglePause()
        {
            var c = cfg.Copy();
            c.Paused = !c.Paused;
            c.Save();
            cfg = c;
            up.Poke();
            Show();
        }

        void ShowSettings()
        {
            if (settingsOpen) return;
            settingsOpen = true;
            try
            {
                using (var f = new SettingsForm(cfg))
                {
                    if (f.ShowDialog() != DialogResult.OK) return;
                    f.Result.Save();
                    cfg = f.Result;
                }
                up.Poke();
                AskAboutExisting();
                Background(up.RefreshBatch);
                Show();
            }
            finally { settingsOpen = false; }
        }

        /// <summary>A new scan folder: send the photos already in it, or only new ones?</summary>
        void AskAboutExisting()
        {
            var c = cfg;
            if (!c.UseFolder || c.ExistingDecided || string.IsNullOrEmpty(c.Folder) || !Directory.Exists(c.Folder)) return;
            var n = Uploader.CountExisting(c.Folder);
            var send = n == 0 || MessageBox.Show(
                "Upload the " + n + " photo" + (n == 1 ? "" : "s") + " already in " + c.Folder + " (and its folders)?\n\n" +
                "Yes: send them to Recollect too" + (n > 500 ? " (up to 500 a day; leave this running and the rest go over the next days)" : "") + ".\n" +
                "No: leave them where they are and send only new scans.",
                "Recollect Scan", MessageBoxButtons.YesNo, MessageBoxIcon.Question) == DialogResult.Yes;
            if (send) { Decided(c.Folder); return; }
            upItem.Text = "Setting aside the photos already here…";
            var folder = c.Folder;
            Background(() => { up.SetAsideExisting(folder); OnUi(() => Decided(folder)); });
        }

        void Decided(string folder)
        {
            if (!string.Equals(cfg.Folder, folder, StringComparison.OrdinalIgnoreCase)) return;  // changed again meanwhile
            var c = cfg.Copy();
            c.ExistingDecided = true;
            c.Save();
            cfg = c;
            Show();
        }

        void Quit()
        {
            up.Stop();
            scanner.Stop();
            icon.Visible = false;
            icon.Dispose();
            ExitThread();
        }
    }
}
