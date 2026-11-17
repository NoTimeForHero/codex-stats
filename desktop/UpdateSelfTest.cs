using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace CodexStats.Desktop
{
    internal static class UpdateSelfTest
    {
        public static void Run()
        {
            string home = Path.Combine(Path.GetTempPath(), "CodexStats-update-test-" + Guid.NewGuid().ToString("N"));
            string bundle = Path.Combine(home, "app");
            Directory.CreateDirectory(bundle);
            File.WriteAllText(Path.Combine(bundle, "desktop-manifest.json"), Json.Write(new { version = "1.0.0" }));
            Version bundledVersion = new Version("1.0.0"), firstVersion = new Version("1.9.0"), secondVersion = new Version("1.10.0");
            try
            {
                ReleaseUpdater updater = Open(home, bundle);
                using (ReleaseFixture absent = new ReleaseFixture())
                {
                    updater.Check(bundledVersion, CancellationToken.None, absent).GetAwaiter().GetResult();
                    Ensure(absent.Requests == 1 && updater.Candidates().Count == 1, "An empty stable release feed changed the launch candidates.");
                }

                updater = ReadyToCheck(home, bundle);
                Fetch(updater, bundledVersion, firstVersion);
                using (ReleaseFixture throttled = new ReleaseFixture())
                {
                    Open(home, bundle).Check(bundledVersion, CancellationToken.None, throttled).GetAwaiter().GetResult();
                    Ensure(throttled.Requests == 0, "Restart bypassed the persisted check interval.");
                }
                LaunchPackage candidate = Open(home, bundle).Candidates().First();
                Ensure(candidate.Trial && candidate.Version == firstVersion && !File.Exists(Path.Combine(candidate.Directory, "CodexStats.exe")), "Staging did not isolate the app directory.");
                updater.Begin(candidate);
                updater.Confirm(candidate);
                Ensure(Open(home, bundle).Candidates().First().Version == firstVersion, "A confirmed update was not reused.");

                updater = ReadyToCheck(home, bundle);
                using (ReleaseFixture invalid = new ReleaseFixture(secondVersion, "0.2.0", false))
                {
                    bool failed = false;
                    try { updater.Check(firstVersion, CancellationToken.None, invalid).GetAwaiter().GetResult(); }
                    catch (InvalidDataException) { failed = true; }
                    Ensure(failed && updater.Available(firstVersion) == null, "A ZIP with a bad checksum was staged.");
                }

                updater = ReadyToCheck(home, bundle);
                Fetch(updater, firstVersion, secondVersion);
                candidate = updater.Candidates().First();
                Ensure(candidate.Version == secondVersion && candidate.Trial, "Version components were not compared numerically.");
                updater.Begin(candidate);
                updater = Open(home, bundle);
                Ensure(updater.Candidates().First().Version == firstVersion && updater.RolledBackVersion == secondVersion, "An interrupted trial did not roll back to the confirmed update.");
                using (ReleaseFixture rejected = new ReleaseFixture(secondVersion))
                {
                    ReadyToCheck(home, bundle).Check(firstVersion, CancellationToken.None, rejected).GetAwaiter().GetResult();
                    Ensure(rejected.Requests == 1, "A rejected release was downloaded again.");
                }

                Version incompatibleVersion = new Version("1.11.0");
                updater = ReadyToCheck(home, bundle);
                Fetch(updater, firstVersion, incompatibleVersion, "0.3.0");
                Ensure(updater.Available(firstVersion) == incompatibleVersion && updater.NeedsNewLauncher(incompatibleVersion) &&
                    updater.Candidates().First().Version == firstVersion, "A payload requiring a newer launcher was selected for startup.");
            }
            finally { RuntimeInstaller.RemoveOwned(Path.GetTempPath(), home); }
        }

        private static ReleaseUpdater Open(string home, string bundle)
        { return new ReleaseUpdater(home, bundle, new Version("0.2.0"), new LauncherLog(home)); }

        private static ReleaseUpdater ReadyToCheck(string home, string bundle)
        {
            string path = Path.Combine(home, "updates", "state.json");
            Dictionary<string, object> state = Json.Read(File.ReadAllText(path));
            state["lastCheckUtc"] = DateTime.UtcNow.AddDays(-2).ToString("o");
            File.WriteAllText(path, Json.Write(state));
            return Open(home, bundle);
        }

        private static void Fetch(ReleaseUpdater updater, Version running, Version target, string minimum = "0.2.0")
        {
            using (ReleaseFixture release = new ReleaseFixture(target, minimum))
            {
                updater.Check(running, CancellationToken.None, release).GetAwaiter().GetResult();
                Ensure(release.Requests == 3 && updater.Available(running) == target, "The release was not downloaded and staged.");
            }
        }

        private static void Ensure(bool condition, string message)
        { if (!condition) throw new InvalidOperationException(message); }

        private sealed class ReleaseFixture : HttpMessageHandler
        {
            private readonly byte[] zip;
            private readonly string metadata, asset;
            private const string Cdn = "https://release-assets.githubusercontent.com/update-fixture.zip";
            public int Requests { get; private set; }

            public ReleaseFixture(Version version = null, string minimum = "0.2.0", bool validDigest = true)
            {
                if (version == null) return;
                string file = "CodexStats-" + version + "-win-x64.zip";
                asset = ReleaseUpdater.ReleasesPage.Replace("/releases/latest", "/releases/download/v" + version + "/" + file);
                SortedDictionary<string, string> files = new SortedDictionary<string, string>(StringComparer.Ordinal)
                {
                    { "dist/client/index.html", "<title>Fixture</title>" }, { "dist/server/main.js", "" },
                    { "package.json", Json.Write(new { version = version.ToString() }) }, { "package-lock.json", "{}" }
                };
                string hashes = String.Concat(files.Select(entry => entry.Key + "\n" + RuntimeInstaller.HashText(entry.Value) + "\n"));
                string manifest = Json.Write(new { version = version.ToString(), minLauncherVersion = minimum,
                    payloadHash = RuntimeInstaller.HashText(hashes), lockHash = RuntimeInstaller.HashText(files["package-lock.json"]) });
                using (MemoryStream output = new MemoryStream())
                {
                    using (ZipArchive archive = new ZipArchive(output, ZipArchiveMode.Create, true))
                    {
                        foreach (KeyValuePair<string, string> item in files) WriteEntry(archive, "app/" + item.Key, item.Value);
                        WriteEntry(archive, "app/desktop-manifest.json", manifest);
                        WriteEntry(archive, "CodexStats.exe", "outside app/");
                    }
                    zip = output.ToArray();
                }
                string hash;
                using (System.Security.Cryptography.SHA256 sha = System.Security.Cryptography.SHA256.Create())
                    hash = BitConverter.ToString(sha.ComputeHash(zip)).Replace("-", "").ToLowerInvariant();
                metadata = Json.Write(new { tag_name = "v" + version, draft = false, prerelease = false, assets = new[] {
                    new { name = file, state = "uploaded", size = zip.Length, digest = "sha256:" + (validDigest ? hash : new string('0', 64)), browser_download_url = asset }
                } });
            }

            protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
            {
                Requests++;
                string url = request.RequestUri.AbsoluteUri;
                HttpResponseMessage response;
                if (url == ReleaseUpdater.LatestApi && metadata == null) response = new HttpResponseMessage(HttpStatusCode.NotFound);
                else if (url == ReleaseUpdater.LatestApi) response = new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(metadata) };
                else if (url == asset) { response = new HttpResponseMessage(HttpStatusCode.Redirect); response.Headers.Location = new Uri(Cdn); }
                else if (url == Cdn) response = new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent(zip) };
                else throw new InvalidOperationException("Unexpected request in release fixture.");
                return Task.FromResult(response);
            }

            private static void WriteEntry(ZipArchive archive, string name, string content)
            {
                using (StreamWriter writer = new StreamWriter(archive.CreateEntry(name).Open(), new UTF8Encoding(false))) writer.Write(content);
            }
        }
    }
}
