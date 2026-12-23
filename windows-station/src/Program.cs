using System;
using System.IO;
using System.Threading;
using System.Windows.Forms;

namespace RecollectScan
{
    static class Program
    {
        // the installer checks this name to see whether the app is running
        public const string MutexName = "RecollectScanStation";

        [STAThread]
        static int Main(string[] args)
        {
            if (args.Length > 0 && args[0] == "--configure") return Configure(args);
            bool first;
            using (new Mutex(true, MutexName, out first))
            {
                if (!first) return 0;  // already running (in the tray)
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new TrayApp());
            }
            return 0;
        }

        /// <summary>Called by the installer: --configure --folder "D:\Scans" --key-file "%TEMP%\...\key.txt" --use-folder 1 --live 0.
        /// The key comes in a file (never on the command line, which Windows can log) that is deleted once it is read.</summary>
        static int Configure(string[] args)
        {
            var c = Config.Load();
            for (var i = 1; i + 1 < args.Length; i += 2)
            {
                var v = args[i + 1];
                switch (args[i])
                {
                    case "--folder":
                        if (!string.Equals(c.Folder, v, StringComparison.OrdinalIgnoreCase)) c.ExistingDecided = false;
                        c.Folder = v;
                        Directory.CreateDirectory(v);
                        break;
                    case "--key-file":
                        if (File.Exists(v))
                        {
                            var key = File.ReadAllText(v).Trim();
                            File.Delete(v);
                            if (Config.LooksLikeKey(key)) c.Key = key;
                        }
                        break;
                    case "--use-folder": c.UseFolder = v == "1"; break;
                    case "--live": c.LiveScan = v == "1"; break;
                }
            }
            c.Save();
            return 0;
        }
    }
}
