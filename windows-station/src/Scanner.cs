using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;

namespace RecollectScan
{
    /// <summary>Live scans: runs a sheet-fed scanner (the Plustek ePhoto Z300) through Windows Image Acquisition
    /// (WIA 2.0 Automation, wiaaut.dll, part of Windows). Waits for a photo in the feeder, scans it, and saves it into
    /// the scan folder as "Recollect scan ....tif"; the Uploader sends it from there. The Plustek driver must be
    /// installed (it is what makes the scanner a WIA device); the Plustek ePhoto app must be closed while this runs.</summary>
    public class Scanner
    {
        public enum State { Off, NotFound, Ready, Scanning, Problem }
        public event Action Changed;
        public State Now { get; private set; }
        public string Message { get; private set; }

        // WIA constants (wiadef.h / WIA Automation)
        const int ScannerDeviceType = 1;
        const int DocumentHandlingStatus = 3087, DocumentHandlingSelect = 3088, Feeder = 1, FeedReady = 1;
        const int CurrentIntent = 6146, HorizontalResolution = 6147, VerticalResolution = 6148, IntentColor = 1;
        const string FormatBmp = "{B96B3CAB-0728-11D3-9D7B-0000F81EF32E}";
        const int PaperEmpty = unchecked((int)0x80210003), PaperJam = unchecked((int)0x80210002), PaperProblem = unchecked((int)0x80210004),
            Offline = unchecked((int)0x80210005), Busy = unchecked((int)0x80210006), WarmingUp = unchecked((int)0x80210007),
            NoDevice = unchecked((int)0x80210015), Communication = unchecked((int)0x8021000A), Locked = unchecked((int)0x8021000D);

        readonly Func<Config> config;
        Thread thread;
        volatile bool stop;

        public Scanner(Func<Config> config) { this.config = config; Now = State.Off; Message = "Live scanning is off"; }

        public void Start()
        {
            thread = new Thread(Loop) { IsBackground = true, Name = "scanner" };
            thread.SetApartmentState(ApartmentState.STA);  // WIA Automation is an STA COM library
            thread.Start();
        }

        public void Stop() { stop = true; }

        void Set(State s, string msg)
        {
            if (Now == s && Message == msg) return;
            Now = s; Message = msg;
            Log.Write("Scanner: " + msg);
            var h = Changed; if (h != null) h();
        }

        static bool EPhotoOpen()
        {
            try { return Process.GetProcesses().Any(p => p.ProcessName.IndexOf("ephoto", StringComparison.OrdinalIgnoreCase) >= 0); }
            catch { return false; }
        }

        void Loop()
        {
            while (!stop)
            {
                var c = config();
                if (!c.LiveScan) { Set(State.Off, "Live scanning is off"); Thread.Sleep(2000); continue; }
                if (EPhotoOpen()) { Set(State.Problem, "Close the Plustek ePhoto app so Recollect can run the scanner"); Thread.Sleep(3000); continue; }
                dynamic device = null;
                try
                {
                    device = Connect();
                    if (device == null) { Set(State.NotFound, "Scanner not found. Is it plugged in and turned on?"); Thread.Sleep(3000); continue; }
                    TrySet(device.Properties, DocumentHandlingSelect, Feeder);
                    Set(State.Ready, "Scanner ready, feed a photo");
                    var lastCheck = DateTime.Now;
                    while (!stop && config().LiveScan)
                    {
                        if (EPhotoOpen()) break;
                        // unplugged? The device leaves the WIA device list.
                        if ((DateTime.Now - lastCheck).TotalSeconds > 5) { lastCheck = DateTime.Now; if (!Present()) break; }
                        var paper = PaperWaiting(device);
                        if (paper == false) { Thread.Sleep(700); continue; }
                        // paper == null: the driver does not report the feeder; try a scan, "no paper" means wait
                        if (ScanOne(device, config())) Set(State.Ready, "Scanner ready, feed a photo");
                        else Thread.Sleep(1000);
                    }
                }
                catch (COMException e)
                {
                    var gone = e.ErrorCode == Offline || e.ErrorCode == NoDevice || e.ErrorCode == Communication;
                    Set(gone ? State.NotFound : State.Problem, Why(e));
                    Thread.Sleep(3000);
                }
                catch (Exception e)
                {
                    Set(State.Problem, "Scanner problem: " + e.Message);
                    Thread.Sleep(5000);
                }
                finally
                {
                    if (device != null) try { Marshal.FinalReleaseComObject(device); } catch { }
                }
            }
        }

        static dynamic Manager() { return Activator.CreateInstance(Type.GetTypeFromProgID("WIA.DeviceManager", true)); }

        /// <summary>The scanner to use: a Plustek/Z300 one if there is one, else the only scanner. Null if none.</summary>
        static dynamic Connect()
        {
            dynamic pick = null;
            foreach (dynamic info in Manager().DeviceInfos)
            {
                if ((int)info.Type != ScannerDeviceType) continue;
                string name = "";
                try { name = (string)info.Properties["Name"].Value; } catch { }
                if (pick == null || name.IndexOf("Z300", StringComparison.OrdinalIgnoreCase) >= 0 || name.IndexOf("Plustek", StringComparison.OrdinalIgnoreCase) >= 0) pick = info;
            }
            return pick == null ? null : pick.Connect();
        }

        static bool Present()
        {
            try { foreach (dynamic info in Manager().DeviceInfos) if ((int)info.Type == ScannerDeviceType) return true; }
            catch { }
            return false;
        }

        static dynamic Find(dynamic props, int id)
        {
            foreach (dynamic p in props) if ((int)p.PropertyID == id) return p;
            return null;
        }

        static void TrySet(dynamic props, int id, object value)
        {
            try { var p = Find(props, id); if (p != null) p.Value = value; }
            catch (Exception e) { Log.Write("Scanner: could not set WIA property " + id + " (" + e.Message + ")"); }
        }

        /// <summary>True or false if the feeder says whether a photo is in it; null if the driver does not say.</summary>
        static bool? PaperWaiting(dynamic device)
        {
            var p = Find(device.Properties, DocumentHandlingStatus);
            if (p == null) return null;
            return ((int)p.Value & FeedReady) != 0;
        }

        /// <summary>Scans one photo into the folder. False if there was no paper.</summary>
        bool ScanOne(dynamic device, Config c)
        {
            dynamic item = device.Items[1];
            TrySet(item.Properties, CurrentIntent, IntentColor);
            var dpi = c.Dpi == 300 ? 300 : 600;  // the Z300's own resolutions
            TrySet(item.Properties, HorizontalResolution, dpi);
            TrySet(item.Properties, VerticalResolution, dpi);
            var tmp = Path.Combine(Path.GetTempPath(), "recollect-scan-" + Guid.NewGuid().ToString("N") + ".bmp");
            try
            {
                Set(State.Scanning, "Scanning…");
                dynamic image;
                try { image = item.Transfer(FormatBmp); }
                catch (COMException e) when (e.ErrorCode == PaperEmpty) { Set(State.Ready, "Scanner ready, feed a photo"); return false; }
                image.SaveFile(tmp);
                Marshal.FinalReleaseComObject(image);
                Save(tmp, c);
                return true;
            }
            finally { try { File.Delete(tmp); } catch { } }
        }

        /// <summary>Writes the scan as TIFF (LZW, lossless) or JPEG (quality 95) under a temporary hidden name, then
        /// renames it, so the Uploader never sees half a file.</summary>
        static void Save(string bmp, Config c)
        {
            Directory.CreateDirectory(c.Folder);
            var jpg = c.Format == "jpg";
            var name = Uploader.ScanPrefix + DateTime.Now.ToString("yyyy-MM-dd HHmmss");
            var part = Path.Combine(c.Folder, "." + name + ".part");
            using (var img = new Bitmap(bmp))
            {
                img.SetResolution(c.Dpi, c.Dpi);
                var codec = ImageCodecInfo.GetImageEncoders().First(e => e.FormatID == (jpg ? ImageFormat.Jpeg : ImageFormat.Tiff).Guid);
                var ps = new EncoderParameters(1);
                ps.Param[0] = jpg ? new EncoderParameter(Encoder.Quality, 95L) : new EncoderParameter(Encoder.Compression, (long)EncoderValue.CompressionLZW);
                img.Save(part, codec, ps);
            }
            var dest = Path.Combine(c.Folder, name + (jpg ? ".jpg" : ".tif"));
            for (var n = 2; File.Exists(dest); n++) dest = Path.Combine(c.Folder, name + " (" + n + ")" + (jpg ? ".jpg" : ".tif"));
            File.Move(part, dest);
            Log.Write("Scanner: saved " + Path.GetFileName(dest));
        }

        static string Why(COMException e)
        {
            switch (e.ErrorCode)
            {
                case PaperJam: return "The photo is stuck in the scanner. Open it and take the photo out.";
                case PaperProblem: return "The scanner had trouble with that photo. Try feeding it again.";
                case Offline: case NoDevice: case Communication: return "Scanner not found. Is it plugged in and turned on?";
                case Busy: case Locked: return "The scanner is busy. Close other scanning apps (like Plustek ePhoto).";
                case WarmingUp: return "The scanner is warming up…";
                default: return "Scanner problem (" + e.Message + ")";
            }
        }
    }
}
