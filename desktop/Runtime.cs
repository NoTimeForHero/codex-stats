using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace CodexStats.Desktop
{
    internal static class Json
    {
        public static string Write(object value) { return new JavaScriptSerializer().Serialize(value); }
        public static Dictionary<string, object> Read(string text) { return new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(text); }
        public static string Text(Dictionary<string, object> value, string key) { object item; return value != null && value.TryGetValue(key, out item) && item != null ? Convert.ToString(item, CultureInfo.InvariantCulture) : ""; }
    }
    internal sealed class LauncherLog
    {
        private readonly object gate = new object();
        public readonly string PathName;
        public LauncherLog(string home) { Directory.CreateDirectory(Path.Combine(home, "logs")); PathName = Path.Combine(home, "logs", "desktop.log"); }
        public void Write(string stage, string detail)
        {
            try
            {
                lock (gate)
                {
                    if (File.Exists(PathName) && new FileInfo(PathName).Length > 1048576)
                    { string previous = PathName + ".1"; if (File.Exists(previous)) File.Delete(previous); File.Move(PathName, previous); }
                    if (detail.Length > 8192) detail = detail.Substring(0, 8192);
                    File.AppendAllText(PathName, Json.Write(new { at = DateTime.UtcNow.ToString("o"), stage = stage, detail = detail }) + Environment.NewLine, new UTF8Encoding(false));
                }
            }
            catch (IOException) { } catch (UnauthorizedAccessException) { }
        }

        public object[] ReadUpdates()
        {
            Queue<object> entries = new Queue<object>();
            lock (gate)
            {
                foreach (string path in new[] { PathName + ".1", PathName })
                {
                    if (!File.Exists(path)) continue;
                    foreach (string line in File.ReadLines(path, Encoding.UTF8))
                    {
                        if (!line.Contains("\"stage\":\"update-")) continue;
                        Dictionary<string, object> entry;
                        try { entry = Json.Read(line); }
                        catch (ArgumentException) { continue; }
                        catch (InvalidOperationException) { continue; }
                        string stage = Json.Text(entry, "stage");
                        if (!stage.StartsWith("update-", StringComparison.Ordinal)) continue;
                        if (entries.Count == 100) entries.Dequeue();
                        entries.Enqueue(new { at = Json.Text(entry, "at"), stage, detail = Json.Text(entry, "detail") });
                    }
                }
            }
            return entries.Reverse().ToArray();
        }
    }
    internal sealed class NodeEnvironment
    {
        public string Executable, Npm, Version, Abi;
        public const string Probe = "JSON.stringify({version:process.versions.node,abi:process.versions.modules,arch:process.arch,platform:process.platform})";
        public static async Task<NodeEnvironment> Detect(ProcessJob job)
        {
            string specified = Environment.GetEnvironmentVariable("CODEX_STATS_NODE");
            string executable = null;
            if (!String.IsNullOrWhiteSpace(specified))
            {
                if (!Path.IsPathRooted(specified) || !File.Exists(specified)) throw new InvalidOperationException("CODEX_STATS_NODE должен содержать абсолютный путь к существующему node.exe.");
                executable = Path.GetFullPath(specified);
            }
            else
            {
                List<string> paths = new List<string>((Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator));
                paths.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs"));
                foreach (string entry in paths)
                {
                    try { string candidate = Path.Combine(entry.Trim().Trim('"'), "node.exe"); if (Path.IsPathRooted(candidate) && File.Exists(candidate)) { executable = Path.GetFullPath(candidate); break; } }
                    catch (ArgumentException) { }
                }
            }
            if (executable == null) throw new InvalidOperationException("Node.js не найден. Установите Node.js 24 или новее (Windows x64) с https://nodejs.org и снова откройте Codex Stats.");
            string text = ""; string errors = "";
            using (OwnedProcess child = job.Start(executable, new string[] { "-p", Probe }, Path.GetDirectoryName(executable), null, delegate(string line) { text = line; }, delegate(string line) { errors = line; }))
            {
                int exit = await Tasks.Timeout(child.Completion, TimeSpan.FromSeconds(15), CancellationToken.None, "Node.js не ответил на проверку версии.");
                if (exit != 0) throw new InvalidOperationException("Не удалось проверить Node.js: " + errors);
            }
            Dictionary<string, object> values;
            try { values = Json.Read(text); } catch { throw new InvalidOperationException("Node.js вернул некорректные сведения о версии."); }
            string version = Json.Text(values, "version"); int major;
            if (!Int32.TryParse(version.Split('.')[0], out major) || major < 24) throw new InvalidOperationException("Найден Node.js " + version + ". Для Codex Stats требуется Node.js 24 или новее. Обновите Node.js: https://nodejs.org");
            if (Json.Text(values, "arch") != "x64" || Json.Text(values, "platform") != "win32" || !Environment.Is64BitProcess) throw new InvalidOperationException("Для этой сборки требуется Node.js для Windows x64. Найдена архитектура: " + Json.Text(values, "arch"));
            string npm = Path.Combine(Path.GetDirectoryName(executable), "node_modules", "npm", "bin", "npm-cli.js");
            if (!File.Exists(npm)) throw new InvalidOperationException("Рядом с Node.js не найден npm. Переустановите Node.js 24 или новее с компонентом npm. Проверенная установка: " + executable);
            string abi = Json.Text(values, "abi");
            if (!Regex.IsMatch(abi, "^[0-9]{1,6}$")) throw new InvalidOperationException("Node.js вернул некорректный ABI.");
            return new NodeEnvironment { Executable = executable, Npm = npm, Version = version, Abi = abi };
        }
    }
    internal static class Tasks
    {
        public static async Task<T> Timeout<T>(Task<T> task, TimeSpan timeout, CancellationToken cancel, string error)
        {
            using (CancellationTokenSource timer = CancellationTokenSource.CreateLinkedTokenSource(cancel))
            {
                Task delay = Task.Delay(timeout, timer.Token);
                Task completed = await Task.WhenAny(task, delay);
                cancel.ThrowIfCancellationRequested();
                if (completed != task) throw new TimeoutException(error);
                timer.Cancel();
                return await task;
            }
        }
    }
    internal sealed class RuntimeInstaller
    {
        private readonly string home, package;
        private readonly NodeEnvironment node;
        private readonly ProcessJob job;
        private readonly LauncherLog log;
        private readonly Action<string, string, string> stage;
        private readonly CancellationToken cancel;
        private List<KeyValuePair<string, string>> files;
        public RuntimeInstaller(string home, string package, NodeEnvironment node, ProcessJob job, LauncherLog log, Action<string, string, string> stage, CancellationToken cancel)
        { this.home = home; this.package = package; this.node = node; this.job = job; this.log = log; this.stage = stage; this.cancel = cancel; }
        public async Task<string> Prepare()
        {
            stage("check", "Проверяем компоненты приложения", "Node.js " + node.Version + " · Windows x64");
            Dictionary<string, object> manifest = ReadManifest(package);
            string hash = Json.Text(manifest, "payloadHash"), lockHash = Json.Text(manifest, "lockHash");
            files = await Task.Run(delegate { return VerifyPackage(package, manifest, cancel); });
            cancel.ThrowIfCancellationRequested();
            string root = Path.Combine(home, "runtime"); Directory.CreateDirectory(root);
            // The per-home launcher mutex excludes any concurrent installer. A killed
            // prior process cannot hold its npm tree alive because of KILL_ON_JOB_CLOSE.
            // Remove only private, precisely named staging directories, preserving all
            // completed runtimes, settings, logs and indexes.
            await Task.Run(delegate
            {
                foreach (string abandoned in Directory.GetDirectories(root, ".staging-*"))
                {
                    cancel.ThrowIfCancellationRequested();
                    if (!Regex.IsMatch(Path.GetFileName(abandoned), "^\\.staging-[a-f0-9]{32}$")) continue;
                    try { RemoveOwned(root, abandoned); log.Write("staging-cleanup", Path.GetFileName(abandoned)); }
                    catch (IOException e) { log.Write("staging-cleanup-skipped", e.Message); }
                    catch (UnauthorizedAccessException e) { log.Write("staging-cleanup-skipped", e.Message); }
                }
            });
            string runtime = Path.Combine(root, hash + "-abi" + node.Abi + "-x64");
            if (Directory.Exists(runtime) && File.Exists(Path.Combine(runtime, ".ready.json")))
            {
                try
                {
                    Dictionary<string, object> marker = Json.Read(File.ReadAllText(Path.Combine(runtime, ".ready.json")));
                    if (Json.Text(marker, "payloadHash") == hash && Json.Text(marker, "lockHash") == lockHash && Json.Text(marker, "abi") == node.Abi && await VerifyPayload(runtime) && await Smoke(runtime))
                    { stage("check", "Компоненты уже установлены", "Запуск без загрузки пакетов"); log.Write("runtime-reuse", runtime); return runtime; }
                }
                catch (OperationCanceledException) { throw; }
                catch (Exception e) { log.Write("runtime-damaged", e.Message); }
            }
            string staging = Path.Combine(root, ".staging-" + Guid.NewGuid().ToString("N"));
            try
            {
                stage("install", "Готовим рабочую копию приложения", "Настройки и статистика сохраняются отдельно");
                await Task.Run(delegate
                {
                    Directory.CreateDirectory(staging);
                    foreach (KeyValuePair<string, string> file in files)
                    {
                        cancel.ThrowIfCancellationRequested();
                        string target = Path.Combine(staging, file.Key.Replace('/', Path.DirectorySeparatorChar));
                        Directory.CreateDirectory(Path.GetDirectoryName(target)); File.Copy(Path.Combine(package, file.Key.Replace('/', Path.DirectorySeparatorChar)), target, true);
                    }
                });
                cancel.ThrowIfCancellationRequested();
                stage("install", "Загружаем и устанавливаем компоненты", "Первый запуск требует интернета. Это может занять несколько минут.");
                log.Write("install-start", staging);
                Directory.CreateDirectory(Path.Combine(home, "npm-cache"));
                Dictionary<string, string> env = new Dictionary<string, string>();
                env["npm_config_cache"] = Path.Combine(home, "npm-cache"); env["npm_config_engine_strict"] = "true"; env["npm_config_loglevel"] = "warn";
                // npm subprocesses must resolve precisely the already verified Node installation.
                env["PATH"] = Path.GetDirectoryName(node.Executable) + Path.PathSeparator + (Environment.GetEnvironmentVariable("PATH") ?? "");
                using (OwnedProcess npm = job.Start(node.Executable, new string[] { node.Npm, "ci", "--omit=dev", "--no-audit", "--no-fund", "--foreground-scripts" }, staging, env,
                    delegate(string line) { log.Write("npm", line); stage("install", "Загружаем и устанавливаем компоненты", line); },
                    delegate(string line) { log.Write("npm-error", line); stage("install", "Загружаем и устанавливаем компоненты", line); }))
                {
                    int code = await Tasks.Timeout(npm.Completion, TimeSpan.FromMinutes(20), cancel, "Установка компонентов не завершилась за 20 минут. Проверьте подключение и попробуйте снова.");
                    if (code != 0) throw new InvalidOperationException("npm ci завершился с кодом " + code + ". Проверьте интернет и подробности в журнале. Для SQLite требуется готовый модуль под выбранную версию Node.js; установщик не добавляет C++ Build Tools.");
                }
                stage("install", "Проверяем установленные компоненты", "SQLite и сжатые журналы Zstandard");
                if (!await Smoke(staging)) throw new InvalidOperationException("Установленные компоненты не прошли проверку SQLite/Zstandard. Подробности доступны в журнале.");
                cancel.ThrowIfCancellationRequested();
                File.WriteAllText(Path.Combine(staging, ".ready.json"), Json.Write(new { payloadHash = hash, lockHash = lockHash, abi = node.Abi, nodeVersion = node.Version, installedAt = DateTime.UtcNow.ToString("o") }), new UTF8Encoding(false));
                if (Directory.Exists(runtime)) RemoveOwned(root, runtime);
                // Windows may briefly retain a handle on the freshly checked native module.
                for (int attempt = 0; ; attempt++)
                {
                    cancel.ThrowIfCancellationRequested();
                    try { Directory.Move(staging, runtime); break; }
                    catch (IOException) { if (attempt >= 8 || Directory.Exists(runtime)) throw; }
                    catch (UnauthorizedAccessException) { if (attempt >= 8 || Directory.Exists(runtime)) throw; }
                    await Task.Delay(250, cancel);
                }
                log.Write("install-complete", runtime);
                return runtime;
            }
            catch
            {
                // In particular, cancel/timeout must stop npm before any staging cleanup.
                job.Dispose();
                throw;
            }
            finally
            {
                // On cancellation the job is closed before cleaning staging, so npm has no
                // remaining handles. Any locked staging directory is harmless and retried later.
                if (Directory.Exists(staging)) { try { RemoveOwned(root, staging); } catch (IOException) { } catch (UnauthorizedAccessException) { } }
            }
        }
        private async Task<bool> VerifyPayload(string runtime)
        {
            return await Task.Run(delegate
            {
                foreach (KeyValuePair<string, string> file in files)
                {
                    cancel.ThrowIfCancellationRequested(); string target = Path.Combine(runtime, file.Key.Replace('/', Path.DirectorySeparatorChar));
                    if (!File.Exists(target) || HashFile(target) != file.Value) return false;
                }
                return true;
            });
        }
        private async Task<bool> Smoke(string directory)
        {
            cancel.ThrowIfCancellationRequested();
            string script = "const Database=require('better-sqlite3');const db=new Database(':memory:');if(db.prepare('SELECT 42 n').get().n!==42)throw Error('sqlite');db.close();const z=require('node:zlib');const b=Buffer.from('Codex Stats');if(!z.zstdDecompressSync(z.zstdCompressSync(b)).equals(b))throw Error('zstd');for(const m of ['fastify','@fastify/static','decimal.js','luxon'])require(m);console.log('smoke-ok');";
            // A damaged cached module can hang during require(). A dedicated job
            // terminates that probe on timeout/cancel before repair starts, releasing
            // its current-directory/module handles so the old runtime can be replaced.
            using (ProcessJob smokeJob = new ProcessJob())
            using (OwnedProcess child = smokeJob.Start(node.Executable, new string[] { "-e", script }, directory, null, delegate(string line) { log.Write("smoke", line); }, delegate(string line) { log.Write("smoke-error", line); }))
            { return await Tasks.Timeout(child.Completion, TimeSpan.FromSeconds(30), cancel, "Превышено время проверки компонентов.") == 0; }
        }
        public static Dictionary<string, object> ReadManifest(string directory)
        {
            try
            {
                string path = Path.Combine(directory, "desktop-manifest.json");
                if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0 || new FileInfo(path).Length > 16384) throw new IOException("Некорректный файл манифеста.");
                return Json.Read(File.ReadAllText(path));
            }
            catch (Exception e) { throw new InvalidOperationException("Не найден или повреждён app/desktop-manifest.json. Распакуйте полный архив приложения.", e); }
        }
        public static List<KeyValuePair<string, string>> VerifyPackage(string directory, Dictionary<string, object> manifest, CancellationToken cancel)
        {
            string hash = Json.Text(manifest, "payloadHash"), lockHash = Json.Text(manifest, "lockHash");
            if (!Regex.IsMatch(hash, "\\A[a-f0-9]{64}\\z") || !Regex.IsMatch(lockHash, "\\A[a-f0-9]{64}\\z")) throw new InvalidOperationException("Некорректный манифест приложения. Распакуйте полный архив заново.");
            List<KeyValuePair<string, string>> result = new List<KeyValuePair<string, string>>();
            Walk(directory, "", result, cancel);
            result.Sort(delegate(KeyValuePair<string, string> a, KeyValuePair<string, string> b) { return StringComparer.Ordinal.Compare(a.Key, b.Key); });
            if (HashList(result) != hash || HashFile(Path.Combine(directory, "package-lock.json")) != lockHash) throw new InvalidOperationException("Файлы приложения повреждены или не соответствуют манифесту. Распакуйте полный архив заново.");
            return result;
        }
        private static void Walk(string directory, string prefix, List<KeyValuePair<string, string>> result, CancellationToken cancel)
        {
            cancel.ThrowIfCancellationRequested();
            if ((File.GetAttributes(directory) & FileAttributes.ReparsePoint) != 0) throw new IOException("Папка приложения не должна содержать символические ссылки.");
            foreach (string file in Directory.GetFiles(directory))
            {
                cancel.ThrowIfCancellationRequested();
                string name = prefix + Path.GetFileName(file);
                if (name == "desktop-manifest.json") continue;
                if ((File.GetAttributes(file) & FileAttributes.ReparsePoint) != 0) throw new IOException("Файлы приложения не должны быть символическими ссылками.");
                result.Add(new KeyValuePair<string, string>(name, HashFile(file)));
            }
            foreach (string child in Directory.GetDirectories(directory)) Walk(child, prefix + Path.GetFileName(child) + "/", result, cancel);
        }
        public static string HashFile(string file) { using (SHA256 sha = SHA256.Create()) using (FileStream input = File.OpenRead(file)) return Hex(sha.ComputeHash(input)); }
        public static string HashText(string text) { using (SHA256 sha = SHA256.Create()) return Hex(sha.ComputeHash(Encoding.UTF8.GetBytes(text))); }
        private static string Hex(byte[] bytes) { return BitConverter.ToString(bytes).Replace("-", "").ToLowerInvariant(); }
        private static string HashList(List<KeyValuePair<string, string>> files)
        { StringBuilder text = new StringBuilder(); foreach (KeyValuePair<string, string> file in files) text.Append(file.Key).Append('\n').Append(file.Value).Append('\n'); return HashText(text.ToString()); }
        internal static void RemoveOwned(string parent, string target)
        {
            string prefix = Path.GetFullPath(parent).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
            string full = Path.GetFullPath(target);
            if (!full.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) || (File.GetAttributes(full) & FileAttributes.ReparsePoint) != 0) throw new IOException("Недопустимый путь рабочей папки.");
            Directory.Delete(full, true);
        }
    }
}
