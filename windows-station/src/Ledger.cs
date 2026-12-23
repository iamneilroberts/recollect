using System;
using System.Collections.Generic;
using System.IO;
using System.Security.Cryptography;

namespace RecollectScan
{
    /// <summary>SHA-256 of every file already sent (or set aside), so a moved or renamed copy is not sent twice.</summary>
    public class Ledger
    {
        static readonly string FilePath = Path.Combine(Config.Dir, "sent.txt");
        readonly HashSet<string> hashes = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        public Ledger()
        {
            if (File.Exists(FilePath)) foreach (var l in File.ReadAllLines(FilePath)) if (l.Length == 64) hashes.Add(l);
        }

        public bool Has(string hash) { lock (hashes) return hashes.Contains(hash); }

        public void Add(string hash)
        {
            lock (hashes)
            {
                if (!hashes.Add(hash)) return;
                Directory.CreateDirectory(Config.Dir);
                File.AppendAllText(FilePath, hash + Environment.NewLine);
            }
        }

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
