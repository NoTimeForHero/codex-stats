using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace CodexStats.Desktop
{
    internal sealed class LaunchPackage
    {
        public readonly string Directory;
        public readonly Version Version;
        public readonly bool Downloaded, Trial;
        public LaunchPackage(string directory, Version version, bool downloaded, bool trial)
        { Directory = directory; Version = version; Downloaded = downloaded; Trial = trial; }
    }

    internal sealed class UpdateRelease
    {
        public readonly Version Version;
        public readonly string Notes, Digest;
        public readonly Uri Archive, Page;
        public readonly long Size;

        public UpdateRelease(Version version, string notes, string digest, Uri archive, Uri page, long size)
        {
            Version = version; Notes = notes; Digest = digest; Archive = archive; Page = page; Size = size;
        }
    }

    internal sealed class ReleaseUpdater
    {
        private const string Repository = "NoTimeForHero/codex-stats";
        internal const string LatestApi = "https://api.github.com/repos/" + Repository + "/releases/latest";
        internal const string ReleasesPage = "https://github.com/" + Repository + "/releases/latest";
        private const int MaxArchiveBytes = 32 * 1024 * 1024, MaxPayloadBytes = 128 * 1024 * 1024;
        private static readonly Regex StableVersion = new Regex(@"\A(0|[1-9][0-9]{0,9})\.(0|[1-9][0-9]{0,9})\.(0|[1-9][0-9]{0,9})\z");
        private static readonly Regex ReservedName = new Regex(@"\A(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(\.|\z)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
        private readonly Version launcherVersion;
        private readonly string root, packages, statePath;
        private readonly LaunchPackage bundled;
        private readonly LauncherLog log;
        private State state;
        public Version RolledBackVersion { get; private set; }

        private sealed class State
        {
            public Version Active, Previous, Pending, Trial, Rejected, Declined;
            public DateTime LastCheckUtc;
            public State Copy() { return (State)MemberwiseClone(); }
        }

        public ReleaseUpdater(string home, string bundledDirectory, Version launcherVersion, LauncherLog log)
        {
            this.launcherVersion = launcherVersion;
            this.log = log;
            root = Path.Combine(home, "updates");
            packages = Path.Combine(root, "packages");
            statePath = Path.Combine(root, "state.json");
            bundled = new LaunchPackage(bundledDirectory, ManifestVersion(bundledDirectory, "version"), false, false);
            state = ReadState();
        }

        public IList<LaunchPackage> Candidates()
        {
            if (state.Trial != null) Reject(state.Trial, "Первый запуск был прерван.");
            CleanUnusedPackages();
            List<LaunchPackage> result = new List<LaunchPackage> { bundled };
            foreach (Version version in new[] { state.Active, state.Previous, state.Pending }.Where(v => v != null).Distinct())
            {
                bool trial = version == state.Pending;
                if (trial && (!IsNewer(version, bundled.Version) || !IsNewer(version, state.Rejected))) continue;
                if (NeedsNewLauncher(version)) continue;
                result.Add(new LaunchPackage(PackagePath(version), version, true, trial));
            }
            return result.OrderByDescending(candidate => candidate.Version).ToList();
        }

        public void Begin(LaunchPackage candidate)
        {
            if (!candidate.Downloaded) return;
            if (candidate.Trial)
            {
                State next = state.Copy();
                next.Trial = candidate.Version;
                Save(next);
                log.Write("update-trial", candidate.Version.ToString());
            }
            ValidateManifest(candidate.Directory, candidate.Version);
        }

        public void Confirm(LaunchPackage candidate)
        {
            if (!candidate.Trial) return;
            State next = state.Copy();
            next.Previous = next.Active;
            next.Active = candidate.Version;
            next.Pending = null;
            next.Trial = null;
            Save(next);
            log.Write("update-applied", candidate.Version.ToString());
        }

        public void Reject(Version version, string reason)
        {
            State next = state.Copy();
            if (next.Active == version) { next.Active = next.Previous; next.Previous = null; }
            if (next.Previous == version) next.Previous = null;
            if (next.Pending == version) next.Pending = null;
            if (next.Trial == version) next.Trial = null;
            if (IsNewer(version, next.Rejected)) next.Rejected = version;
            RolledBackVersion = version;
            log.Write("update-rollback", version + " | " + reason);
            try { Save(next); }
            catch (IOException e) { state = next; log.Write("update-state-error", e.Message); }
            catch (UnauthorizedAccessException e) { state = next; log.Write("update-state-error", e.Message); }
        }

        public Version Available(Version running)
        {
            return new[] { state.Pending, state.Active, state.Previous }.Where(v => IsNewer(v, running) && (v == state.Pending || NeedsNewLauncher(v))).Max();
        }

        public bool NeedsNewLauncher(Version version)
        {
            return IsNewer(ManifestVersion(PackagePath(version), "minLauncherVersion"), launcherVersion);
        }

        public TimeSpan TimeUntilCheck
        {
            get
            {
                TimeSpan elapsed = DateTime.UtcNow - state.LastCheckUtc;
                TimeSpan interval = TimeSpan.FromDays(1);
                return elapsed >= TimeSpan.Zero && elapsed < interval ? interval - elapsed : TimeSpan.Zero;
            }
        }

        public bool IsRejected(Version version)
        {
            return !IsNewer(version, state.Rejected);
        }

        public void Decline(UpdateRelease release)
        {
            State next = state.Copy();
            next.Declined = release.Version;
            Save(next);
            log.Write("update-declined", release.Version.ToString());
        }

        public async Task<UpdateRelease> Check(Version running, bool manual, CancellationToken cancel, HttpMessageHandler handler = null)
        {
            if (!manual && TimeUntilCheck > TimeSpan.Zero) return null;
            cancel.ThrowIfCancellationRequested();
            State checking = state.Copy();
            checking.LastCheckUtc = DateTime.UtcNow;
            try { Save(checking); }
            catch { state.LastCheckUtc = checking.LastCheckUtc; throw; }
            Version floor = new[] { running, state.Active, state.Previous, state.Pending }.Max();
            Version rejected = manual ? null : state.Rejected, declined = manual ? null : state.Declined;
            log.Write("update-check", manual ? "Ручная проверка GitHub" : "Фоновая проверка GitHub");
            UpdateRelease release = await Task.Run(() => FindRelease(floor, rejected, declined, cancel, handler), cancel);
            log.Write("update-check-result", release == null ? "Нового выпуска для установки нет." : "Выпуск " + release.Version);
            return release;
        }

        public async Task Stage(UpdateRelease release, CancellationToken cancel, HttpMessageHandler handler = null)
        {
            cancel.ThrowIfCancellationRequested();
            if (IsRejected(release.Version)) throw new InvalidOperationException("Эта версия ранее не запустилась.");
            string staging = Path.Combine(packages, ".staging-" + Guid.NewGuid().ToString("N"));
            Version version = release.Version;
            log.Write("update-download", version.ToString());
            try
            {
                await Task.Run(() => Download(release, staging, cancel, handler), cancel);
                cancel.ThrowIfCancellationRequested();
                string target = PackagePath(version);
                if (Directory.Exists(target)) RuntimeInstaller.RemoveOwned(packages, target);
                Directory.Move(Path.Combine(staging, "app"), target);
                State next = state.Copy();
                next.Pending = version;
                Save(next);
                log.Write("update-staged", version.ToString());
            }
            finally { RemoveUnused(staging); }
        }

        private static HttpClient CreateClient(HttpMessageHandler handler)
        {
            HttpClient client = new HttpClient(handler ?? new HttpClientHandler { AllowAutoRedirect = false }, handler == null);
            client.Timeout = TimeSpan.FromSeconds(20);
            client.MaxResponseContentBufferSize = 1024 * 1024;
            client.DefaultRequestHeaders.UserAgent.ParseAdd("CodexStats-Desktop");
            return client;
        }

        private static async Task<UpdateRelease> FindRelease(Version floor, Version rejected, Version declined, CancellationToken cancel, HttpMessageHandler handler)
        {
            using (HttpClient client = CreateClient(handler))
            {
                Dictionary<string, object> release;
                using (HttpRequestMessage request = new HttpRequestMessage(HttpMethod.Get, LatestApi))
                {
                    request.Headers.Accept.ParseAdd("application/vnd.github+json");
                    request.Headers.Add("X-GitHub-Api-Version", "2022-11-28");
                    using (HttpResponseMessage response = await client.SendAsync(request, cancel))
                    {
                        if (response.StatusCode == HttpStatusCode.NotFound) return null;
                        response.EnsureSuccessStatusCode();
                        release = Json.Read(await response.Content.ReadAsStringAsync());
                    }
                }

                string tag = Json.Text(release, "tag_name");
                Version version = ParseVersion(tag.StartsWith("v", StringComparison.Ordinal) ? tag.Substring(1) : tag);
                if (!IsNewer(version, floor) || !IsNewer(version, rejected) || version == declined ||
                    Json.Text(release, "draft") == "True" || Json.Text(release, "prerelease") == "True") return null;
                string name = "CodexStats-" + version + "-win-x64.zip";
                object value;
                IEnumerable assets = release.TryGetValue("assets", out value) ? value as IEnumerable : null;
                Dictionary<string, object> asset = assets == null ? null : assets.OfType<Dictionary<string, object>>()
                    .SingleOrDefault(item => Json.Text(item, "name") == name && Json.Text(item, "state") == "uploaded");
                string digest = Json.Text(asset, "digest");
                long size;
                if (asset == null || !Regex.IsMatch(digest, @"\Asha256:[a-fA-F0-9]{64}\z") ||
                    !Int64.TryParse(Json.Text(asset, "size"), NumberStyles.None, CultureInfo.InvariantCulture, out size) || size <= 0 || size > MaxArchiveBytes)
                    throw new InvalidDataException("Для релиза " + tag + " отсутствует подходящий ZIP с метаданными SHA-256.");
                string releases = "https://github.com/" + Repository + "/releases/";
                string url = releases + "download/" + tag + "/" + name;
                if (!String.Equals(url, Json.Text(asset, "browser_download_url"), StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("Некорректный адрес ZIP релиза.");
                string notes = Json.Text(release, "body").Trim();
                if (notes.Length > 1500) notes = notes.Substring(0, 1500) + "…";
                return new UpdateRelease(version, notes, digest.Substring(7), new Uri(url), new Uri(releases + "tag/" + tag), size);
            }
        }

        private static async Task Download(UpdateRelease release, string staging, CancellationToken cancel, HttpMessageHandler handler)
        {
            using (CancellationTokenSource timeout = CancellationTokenSource.CreateLinkedTokenSource(cancel))
            using (HttpClient client = CreateClient(handler))
            {
                timeout.CancelAfter(TimeSpan.FromMinutes(2));
                CancellationToken token = timeout.Token;
                Directory.CreateDirectory(staging);
                string zip = Path.Combine(staging, "release.zip");
                await DownloadArchive(client, release.Archive, zip, release.Size, token);
                if (!String.Equals(RuntimeInstaller.HashFile(zip), release.Digest, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("SHA-256 ZIP не совпадает с данными GitHub.");
                string app = Path.Combine(staging, "app");
                ExtractPackage(zip, app, token);
                RuntimeInstaller.VerifyPackage(app, ValidateManifest(app, release.Version), token);
            }
        }

        private static async Task DownloadArchive(HttpClient client, Uri uri, string zip, long size, CancellationToken token)
        {
            for (int redirect = 0; redirect <= 5; redirect++)
            {
                if (uri.Scheme != Uri.UriSchemeHttps || !uri.IsDefaultPort || uri.UserInfo.Length != 0 ||
                    (uri.Host != "github.com" && uri.Host != "release-assets.githubusercontent.com" && uri.Host != "objects.githubusercontent.com"))
                    throw new InvalidDataException("Некорректный адрес перенаправления GitHub.");
                using (HttpResponseMessage response = await client.GetAsync(uri, HttpCompletionOption.ResponseHeadersRead, token))
                {
                    int status = (int)response.StatusCode;
                    if (status >= 300 && status < 400 && response.Headers.Location != null)
                    { uri = new Uri(uri, response.Headers.Location); continue; }
                    response.EnsureSuccessStatusCode();
                    if (response.Content.Headers.ContentLength.HasValue && response.Content.Headers.ContentLength != size)
                        throw new InvalidDataException("Размер ZIP не совпадает с данными GitHub.");
                    using (token.Register(response.Dispose))
                    using (Stream source = await response.Content.ReadAsStreamAsync())
                    using (FileStream output = new FileStream(zip, FileMode.CreateNew, FileAccess.Write, FileShare.None, 81920, true))
                    {
                        byte[] buffer = new byte[81920];
                        long total = 0;
                        int read;
                        while ((read = await source.ReadAsync(buffer, 0, buffer.Length, token)) != 0)
                        {
                            total += read;
                            if (total > size) throw new InvalidDataException("Скачанный ZIP больше указанного размера.");
                            await output.WriteAsync(buffer, 0, read, token);
                        }
                        if (total != size) throw new InvalidDataException("Скачанный ZIP неполный.");
                    }
                    return;
                }
            }
            throw new InvalidDataException("Слишком много перенаправлений при скачивании ZIP.");
        }

        private static void ExtractPackage(string zip, string app, CancellationToken token)
        {
            Directory.CreateDirectory(app);
            string prefix = Path.GetFullPath(app) + Path.DirectorySeparatorChar;
            using (ZipArchive archive = ZipFile.OpenRead(zip))
            {
                if (archive.Entries.Count > 2048) throw new InvalidDataException("Слишком много файлов в ZIP релиза.");
                HashSet<string> files = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                char[] invalid = Path.GetInvalidFileNameChars();
                byte[] buffer = new byte[81920];
                long total = 0;
                foreach (ZipArchiveEntry entry in archive.Entries)
                {
                    token.ThrowIfCancellationRequested();
                    string name = entry.FullName.Replace('\\', '/');
                    if (!name.StartsWith("app/", StringComparison.OrdinalIgnoreCase) || name.Length == 4) continue;
                    bool directory = name.EndsWith("/", StringComparison.Ordinal);
                    string[] parts = name.Substring(4, name.Length - 4 - (directory ? 1 : 0)).Split('/');
                    if (parts.Any(part => part.Length == 0 || part.EndsWith(".", StringComparison.Ordinal) || part.EndsWith(" ", StringComparison.Ordinal) ||
                        part.IndexOfAny(invalid) >= 0 || ReservedName.IsMatch(part) || part.Equals("node_modules", StringComparison.OrdinalIgnoreCase)))
                        throw new InvalidDataException("Недопустимый путь внутри app/.");
                    string path = Path.GetFullPath(Path.Combine(app, Path.Combine(parts)));
                    if (!path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("Файл ZIP выходит за пределы app/.");
                    if (directory) continue;
                    if (!files.Add(path) || entry.Length > MaxPayloadBytes - total) throw new InvalidDataException("Дубликат файла или превышен допустимый размер app/.");
                    Directory.CreateDirectory(Path.GetDirectoryName(path));
                    using (Stream source = entry.Open())
                    using (FileStream output = new FileStream(path, FileMode.CreateNew))
                    {
                        long written = 0;
                        int read;
                        while ((read = source.Read(buffer, 0, buffer.Length)) != 0)
                        {
                            token.ThrowIfCancellationRequested();
                            written += read;
                            if (written > entry.Length) throw new InvalidDataException("Размер файла в ZIP не совпадает с метаданными.");
                            output.Write(buffer, 0, read);
                        }
                        if (written != entry.Length) throw new InvalidDataException("Файл в ZIP неполный.");
                        total += written;
                    }
                }
            }
        }

        private static Dictionary<string, object> ValidateManifest(string directory, Version version)
        {
            Dictionary<string, object> manifest = RuntimeInstaller.ReadManifest(directory);
            if (ParseVersion(Json.Text(manifest, "version")) != version || ParseVersion(Json.Text(manifest, "minLauncherVersion")) == null)
                throw new InvalidDataException("Версия приложения или оболочки в манифесте некорректна.");
            if (!File.Exists(Path.Combine(directory, "package.json")) || !File.Exists(Path.Combine(directory, "dist", "server", "main.js")) ||
                !File.Exists(Path.Combine(directory, "dist", "client", "index.html"))) throw new InvalidDataException("В ZIP отсутствуют файлы запуска приложения.");
            return manifest;
        }

        private string PackagePath(Version version) { return Path.Combine(packages, version.ToString()); }

        private static bool IsNewer(Version version, Version baseline)
        { return version != null && version.CompareTo(baseline) > 0; }

        private static Version ParseVersion(string text)
        {
            Version version;
            return StableVersion.IsMatch(text) && Version.TryParse(text, out version) ? version : null;
        }

        private static Version ManifestVersion(string directory, string key)
        {
            try { return ParseVersion(Json.Text(RuntimeInstaller.ReadManifest(directory), key)); }
            catch (InvalidOperationException) { return null; }
        }

        private State ReadState()
        {
            try
            {
                if (!File.Exists(statePath)) return new State();
                if (new FileInfo(statePath).Length > 16384) throw new InvalidDataException("Слишком большой файл состояния обновления.");
                Dictionary<string, object> saved = Json.Read(File.ReadAllText(statePath));
                DateTime checkedAt;
                DateTime.TryParseExact(Json.Text(saved, "lastCheckUtc"), "o", CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out checkedAt);
                return new State { Active = ParseVersion(Json.Text(saved, "active")), Previous = ParseVersion(Json.Text(saved, "previous")),
                    Pending = ParseVersion(Json.Text(saved, "pending")), Trial = ParseVersion(Json.Text(saved, "trial")), Rejected = ParseVersion(Json.Text(saved, "rejected")),
                    Declined = ParseVersion(Json.Text(saved, "declined")),
                    LastCheckUtc = checkedAt.ToUniversalTime() };
            }
            catch (Exception e) { log.Write("update-state-error", e.Message); return new State(); }
        }

        private void Save(State next)
        {
            Directory.CreateDirectory(root);
            string temp = statePath + ".tmp";
            byte[] bytes = Encoding.UTF8.GetBytes(Json.Write(new { active = VersionText(next.Active), previous = VersionText(next.Previous),
                pending = VersionText(next.Pending), trial = VersionText(next.Trial), rejected = VersionText(next.Rejected),
                declined = VersionText(next.Declined), lastCheckUtc = next.LastCheckUtc.ToString("o") }));
            using (FileStream stream = new FileStream(temp, FileMode.Create, FileAccess.Write, FileShare.None))
            { stream.Write(bytes, 0, bytes.Length); stream.Flush(true); }
            if (File.Exists(statePath)) File.Replace(temp, statePath, null);
            else File.Move(temp, statePath);
            state = next;
        }

        private static string VersionText(Version version) { return version == null ? null : version.ToString(); }

        private void CleanUnusedPackages()
        {
            try
            {
                if (!Directory.Exists(packages)) return;
                foreach (string directory in Directory.GetDirectories(packages))
                {
                    string name = Path.GetFileName(directory);
                    Version version = ParseVersion(name);
                    if (Regex.IsMatch(name, @"\A\.staging-[a-f0-9]{32}\z") ||
                        (version != null && version != state.Active && version != state.Previous && version != state.Pending)) RemoveUnused(directory);
                }
            }
            catch (IOException e) { log.Write("update-cleanup-error", e.Message); }
            catch (UnauthorizedAccessException e) { log.Write("update-cleanup-error", e.Message); }
        }

        private void RemoveUnused(string directory)
        {
            try { if (Directory.Exists(directory)) RuntimeInstaller.RemoveOwned(packages, directory); }
            catch (IOException e) { log.Write("update-cleanup-error", e.Message); }
            catch (UnauthorizedAccessException e) { log.Write("update-cleanup-error", e.Message); }
        }
    }
}
