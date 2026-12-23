using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Windows.Forms;

namespace RecollectScan
{
    /// <summary>Scan folder, the two ways of scanning, scan quality and the station key.</summary>
    public class SettingsForm : Form
    {
        public Config Result { get; private set; }
        readonly Config start;
        readonly TextBox folder = new TextBox { Width = 330 };
        readonly CheckBox useFolder = new CheckBox { AutoSize = true, Text = "Send photos saved in this folder (from the Plustek app, or copied in; folders inside it too)" };
        readonly CheckBox live = new CheckBox { AutoSize = true, Text = "Run the scanner myself: feed a photo and it scans (close the Plustek ePhoto app)" };
        readonly ComboBox dpi = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Width = 220 };
        readonly ComboBox format = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Width = 220 };
        readonly TextBox key = new TextBox { Width = 330 };
        static readonly int[] Dpis = { 300, 600, 1200 };

        public SettingsForm(Config c)
        {
            start = c;
            Text = "Recollect Scan settings";
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = MinimizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            AutoSize = true;
            AutoSizeMode = AutoSizeMode.GrowAndShrink;
            Font = new Font("Segoe UI", 9.5f);
            Padding = new Padding(12);

            var t = new TableLayoutPanel { ColumnCount = 1, AutoSize = true, Dock = DockStyle.Fill };
            Controls.Add(t);
            Action<Control> add = x => t.Controls.Add(x);
            Func<string, Label> label = s => new Label { Text = s, AutoSize = true, Margin = new Padding(0, 10, 0, 2) };

            add(label("Scan folder (set the Plustek app to save scans here too)"));
            folder.Text = c.Folder ?? "";
            var browse = new Button { Text = "Choose…", AutoSize = true };
            browse.Click += (s, e) =>
            {
                using (var d = new FolderBrowserDialog { Description = "Pick the folder for your scans", SelectedPath = folder.Text })
                    if (d.ShowDialog(this) == DialogResult.OK) folder.Text = d.SelectedPath;
            };
            var row = new FlowLayoutPanel { AutoSize = true, Margin = Padding.Empty };
            row.Controls.Add(folder);
            row.Controls.Add(browse);
            add(row);

            add(label("How do you scan?"));
            useFolder.Checked = c.UseFolder;
            live.Checked = c.LiveScan;
            add(useFolder);
            add(live);

            add(label("Scan quality (when this app runs the scanner)"));
            dpi.Items.AddRange(new object[] { "300 dpi", "600 dpi (recommended)", "1200 dpi (very large files)" });
            dpi.SelectedIndex = Math.Max(0, Array.IndexOf(Dpis, c.Dpi));
            add(dpi);
            format.Items.AddRange(new object[] { "TIFF (best, larger files)", "JPEG (smaller files)" });
            format.SelectedIndex = c.Format == "jpg" ? 1 : 0;
            add(format);

            add(label(c.Key == null ? "Station key (make one on recollect.family: Settings, Scan station)" : "New station key (leave empty to keep the one you have)"));
            add(key);

            var plustek = new LinkLabel { Text = "Get Plustek scanner software", AutoSize = true, Margin = new Padding(0, 10, 0, 0) };
            plustek.LinkClicked += (s, e) => Process.Start(new ProcessStartInfo(Config.PlustekPage) { UseShellExecute = true });
            add(plustek);

            var ok = new Button { Text = "Save", AutoSize = true };
            var cancel = new Button { Text = "Cancel", AutoSize = true, DialogResult = DialogResult.Cancel };
            ok.Click += (s, e) => Save();
            var buttons = new FlowLayoutPanel { AutoSize = true, FlowDirection = FlowDirection.RightToLeft, Dock = DockStyle.Fill, Margin = new Padding(0, 14, 0, 0) };
            buttons.Controls.Add(cancel);
            buttons.Controls.Add(ok);
            add(buttons);
            AcceptButton = ok;
            CancelButton = cancel;
        }

        void Save()
        {
            if (!useFolder.Checked && !live.Checked) { Say("Pick at least one way of scanning."); return; }
            var path = folder.Text.Trim().Trim('"');
            if (path.Length == 0) { Say("Pick a scan folder."); return; }
            try { Directory.CreateDirectory(path); } catch (Exception e) { Say("That folder can't be used: " + e.Message); return; }

            var c = start.Copy();
            if (!string.Equals(c.Folder, path, StringComparison.OrdinalIgnoreCase)) c.ExistingDecided = false;
            if (!c.UseFolder && useFolder.Checked) c.ExistingDecided = false;
            c.Folder = path;
            c.UseFolder = useFolder.Checked;
            c.LiveScan = live.Checked;
            c.Dpi = Dpis[dpi.SelectedIndex];
            c.Format = format.SelectedIndex == 1 ? "jpg" : "tif";

            var k = key.Text.Trim();
            if (k.Length > 0)
            {
                if (!Config.LooksLikeKey(k)) { Say("That doesn't look like a station key. Copy it again from recollect.family (it starts with rs_)."); return; }
                Cursor = Cursors.WaitCursor;
                var r = Api.Check(k);
                Cursor = Cursors.Default;
                if (r.Code == 401) { Say("Recollect does not accept that key. Make a new one on recollect.family (Settings, Scan station)."); return; }
                if (!r.Ok && MessageBox.Show(this, "Couldn't check the key: " + r.Error + "\n\nSave it anyway?", Text, MessageBoxButtons.YesNo, MessageBoxIcon.Warning) != DialogResult.Yes) return;
                if (r.Ok) Say(r.BatchTitle != null ? "The key works. Scans go into \"" + r.BatchTitle + "\"." : "The key works. Now pick a batch to scan into on recollect.family.", MessageBoxIcon.Information);
                c.Key = k;
            }
            else if (c.Key == null) { Say("Paste your station key."); return; }

            Result = c;
            DialogResult = DialogResult.OK;
        }

        void Say(string s, MessageBoxIcon i = MessageBoxIcon.Warning) { MessageBox.Show(this, s, Text, MessageBoxButtons.OK, i); }
    }
}
