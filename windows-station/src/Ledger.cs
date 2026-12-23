using System;
using System.Collections.Generic;
using System.IO;
using System.Security.Cryptography;

namespace RecollectScan
{
    /// <summary>A set of lines kept in a file under %APPDATA%\Recollect Scan. Two are used: sent.txt, the SHA-256 of
    /// every photo sent (so a moved or renamed copy is not sent twice), and set-aside.txt, the photos that were already
    /// in the folder when she chose not to upload them (path|size|time; left where they are, never sent).</summary>
    public class Ledger
    {
        readonly string filePath;
        readonly HashSet<string> lines = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        public Ledger(string fileName)
        {
            filePath = Path.Combine(Config.Dir, fileName);
            if (File.Exists(filePath)) foreach (var l in File.ReadAllLines(filePath)) if (l.Length > 0) lines.Add(l);
        }

        public bool Has(string line) { lock (lines) return lines.Contains(line); }

        public void Add(string line)
        {
            lock (lines)
            {
                if (!lines.Add(line)) return;
                Directory.CreateDirectory(Config.Dir);
                // a file cut off mid-line (power loss) must not glue two entries together
                var lead = "";
                if (File.Exists(filePath))
                    using (var fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
                        if (fs.Length > 0) { fs.Seek(-1, SeekOrigin.End); if (fs.ReadByte() != '\n') lead = Environment.NewLine; }
                File.AppendAllText(filePath, lead + line + Environment.NewLine);
            }
        }

        /// <summary>Who the file is right now, for set-aside.txt.</summary>
        public static string Signature(FileInfo f) { return f.FullName + "|" + f.Length + "|" + f.LastWriteTimeUtc.Ticks; }

        public static string Hash(string path)
        {
            using (var sha = SHA256.Create())
            using (var s = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 1 << 20))
                return BitConverter.ToString(sha.ComputeHash(s)).Replace("-", "").ToLowerInvariant();
        }
    }

    /// <summary>A small log in %LOCALAPPDATA%\Recollect Scan\station.log. Never given the key.</summary>
    public static class Log
    {
        static readonly string Dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Recollect Scan");
        static readonly string FilePath = Path.Combine(Dir, "station.log");
        static readonly object Gate = new object();

        public static void Write(string text)
        {
            lock (Gate)
            {
                try
                {
                    Directory.CreateDirectory(Dir);
                    if (File.Exists(FilePath) && new FileInfo(FilePath).Length > 1_000_000)
                    {
                        File.Copy(FilePath, FilePath + ".old", true);
                        File.Delete(FilePath);
                    }
                    File.AppendAllText(FilePath, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "  " + text + Environment.NewLine);
                }
                catch { }
            }
        }

        public static string Folder { get { return Dir; } }
    }
}
