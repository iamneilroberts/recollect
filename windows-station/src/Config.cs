using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Security.Cryptography;
using System.Text;

namespace RecollectScan
{
    /// <summary>Settings in %APPDATA%\Recollect Scan\settings.json. The station key is kept only encrypted with
    /// Windows DPAPI for this Windows user (it cannot be read by another user or on another computer).</summary>
    [DataContract]
    public class Config
    {
        public const string Site = "https://recollect.family";
        public const string PlustekPage = "https://plustek.com/us/products/film-photo-scanners/ephoto-z300/support.php";
        public static readonly string Dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "Recollect Scan");
        static readonly string FilePath = Path.Combine(Dir, "settings.json");
        static readonly byte[] Entropy = Encoding.UTF8.GetBytes("Recollect Scan station key");

        [DataMember] public string Folder;
        [DataMember] public string KeyProtected;   // base64 of the DPAPI-encrypted key
        [DataMember] public bool UseFolder;        // send every photo saved into the folder (ePhoto, copied archives)
        [DataMember] public bool LiveScan;         // this app runs the scanner itself
        [DataMember] public int Dpi;               // 300 or 600 (the Z300 scans at up to 600)
        [DataMember] public string Format;         // "tif" or "jpg"
        [DataMember] public bool ExistingDecided;  // the "upload the photos already here?" question was answered for Folder
        [DataMember] public bool Paused;

        public Config() { Defaults(); }
        [OnDeserializing] void OnDeserializing(StreamingContext _) { Defaults(); }
        void Defaults() { UseFolder = true; Dpi = 600; Format = "tif"; }

        public static Config Load()
        {
            try
            {
                using (var s = File.OpenRead(FilePath))
                    return (Config)new DataContractJsonSerializer(typeof(Config)).ReadObject(s);
            }
            catch { return new Config(); }
        }

        public void Save()
        {
            Directory.CreateDirectory(Dir);
            var tmp = FilePath + ".tmp";
            using (var s = File.Create(tmp)) new DataContractJsonSerializer(typeof(Config)).WriteObject(s, this);
            if (File.Exists(FilePath)) File.Replace(tmp, FilePath, null); else File.Move(tmp, FilePath);
        }

        public Config Copy() { return (Config)MemberwiseClone(); }

        public string Key
        {
            get
            {
                if (string.IsNullOrEmpty(KeyProtected)) return null;
                try { return Encoding.UTF8.GetString(ProtectedData.Unprotect(Convert.FromBase64String(KeyProtected), Entropy, DataProtectionScope.CurrentUser)); }
                catch { return null; }
            }
            set
            {
                KeyProtected = string.IsNullOrEmpty(value) ? null
                    : Convert.ToBase64String(ProtectedData.Protect(Encoding.UTF8.GetBytes(value.Trim()), Entropy, DataProtectionScope.CurrentUser));
            }
        }

        public static bool LooksLikeKey(string k) { return k != null && System.Text.RegularExpressions.Regex.IsMatch(k.Trim(), "^r[ks]_[A-Za-z0-9_-]{10,100}$"); }
    }
}
