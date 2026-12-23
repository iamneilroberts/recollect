using System;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Text;

namespace RecollectScan
{
    /// <summary>The two calls the station makes: GET /u/check and PUT /u/upload. The key is sent only as a Bearer
    /// header to recollect.family over HTTPS.</summary>
    public static class Api
    {
#pragma warning disable 0649 // filled in by the JSON reader
        [DataContract] class Reply { [DataMember(Name = "batch_title")] public string BatchTitle; [DataMember(Name = "error")] public string Error; }
#pragma warning restore 0649

        public class Result
        {
            public int Code;          // 0: no answer (network)
            public string BatchTitle;
            public string Error;      // a sentence to show
            public bool Ok { get { return Code == 200; } }
        }

        static readonly HttpClient Client;

        static Api()
        {
            // .NET Framework may not offer TLS 1.2 by default
            ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12;
            // a redirect is the Cloudflare sign-in page, never a success
            Client = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false }) { Timeout = TimeSpan.FromMinutes(30) };
            Client.DefaultRequestHeaders.UserAgent.ParseAdd("RecollectScan/1.0");
        }

        public static string BaseUrl = Config.Site;

        public static Result Check(string key) { return Send(HttpMethod.Get, "/u/check", key, null); }

        public static Result Upload(string key, string file, string name, DateTime modifiedUtc)
        {
            var ms = (long)(modifiedUtc - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
            return Send(HttpMethod.Put, "/u/upload?name=" + Uri.EscapeDataString(name) + "&modified=" + ms, key, file);
        }

        static Result Send(HttpMethod method, string path, string key, string file)
        {
            var r = new Result();
            try
            {
                using (var req = new HttpRequestMessage(method, BaseUrl + path))
                using (var fs = file == null ? null : new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read, 1 << 20))
                {
                    req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", key);
                    if (fs != null)
                    {
                        req.Content = new StreamContent(fs, 1 << 20);  // a seekable stream, so Content-Length is sent
                        req.Content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
                    }
                    using (var res = Client.SendAsync(req).GetAwaiter().GetResult())
                    {
                        r.Code = (int)res.StatusCode;
                        var text = res.Content.ReadAsStringAsync().GetAwaiter().GetResult();
                        Reply j = null;
                        try { j = (Reply)new DataContractJsonSerializer(typeof(Reply)).ReadObject(new MemoryStream(Encoding.UTF8.GetBytes(text))); } catch { }
                        if (j != null) { r.BatchTitle = j.BatchTitle; r.Error = j.Error; }
                        if (r.Code >= 300 && r.Code < 400) r.Error = "Recollect is not set up for the scan station yet (ask whoever runs your family's Recollect)";
                        else if (r.Code != 200 && string.IsNullOrEmpty(r.Error)) r.Error = "Recollect answered with error " + r.Code;
                        else if (r.Code == 200 && j == null) { r.Code = 502; r.Error = "Recollect gave an answer this app does not understand"; }
                    }
                }
            }
            catch (Exception e)
            {
                r.Code = 0;
                r.Error = "Could not reach recollect.family (" + (e.InnerException ?? e).Message + ")";
            }
            return r;
        }
    }
}
