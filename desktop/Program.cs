using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Net.Http;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

[assembly: System.Reflection.AssemblyTitle("Codex Stats")]
[assembly: System.Reflection.AssemblyDescription("Локальная статистика Codex GUI для Windows и WSL")]
[assembly: System.Reflection.AssemblyCompany("Codex Stats")]
[assembly: System.Reflection.AssemblyProduct("Codex Stats")]
[assembly: System.Reflection.AssemblyVersion("0.4.0.0")]

namespace CodexStats.Desktop
{
    internal static class Program
    {
        public static readonly string BaseDirectory = AppDomain.CurrentDomain.BaseDirectory;
        [STAThread]
        private static int Main(string[] args)
        {
            bool tray = args.Contains("--tray");
            bool check = args.Contains("--check-environment"), selfTest = args.Contains("--self-test");
            int fixture = Array.IndexOf(args, "--job-fixture");
            if (check || selfTest || fixture >= 0)
            {
                // A GUI-subsystem executable has no console code page. Its inherited
                // redirected stdout still works when used as a stream directly.
                System.IO.StreamWriter stdout = new System.IO.StreamWriter(Console.OpenStandardOutput(), new System.Text.UTF8Encoding(false));
                stdout.AutoFlush = true; Console.SetOut(stdout);
            }
            try
            {
                if (selfTest) return SelfTest.Run();
                if (fixture >= 0)
                {
                    if (fixture + 1 >= args.Length) throw new ArgumentException("--job-fixture requires a JSON output path.");
                    return SelfTest.RunFixture(args[fixture + 1]);
                }
                string home = Environment.GetEnvironmentVariable("CODEX_STATS_DESKTOP_HOME");
                if (String.IsNullOrWhiteSpace(home)) home = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "CodexStats");
                else if (!Path.IsPathRooted(home)) throw new InvalidOperationException("CODEX_STATS_DESKTOP_HOME должен быть абсолютным путём.");
                home = Path.GetFullPath(home); Directory.CreateDirectory(home);
                LauncherLog log = new LauncherLog(home);
                string identity = WindowsIdentity.GetCurrent().User.Value;
                string name = "CodexStats-" + RuntimeInstaller.HashText(identity + "\n" + home.ToLowerInvariant()).Substring(0, 24);
                bool restart = false;
                using (Mutex mutex = new Mutex(false, "Local\\" + name))
                {
                    bool acquired;
                    try { acquired = mutex.WaitOne(0); }
                    catch (AbandonedMutexException) { acquired = true; }
                    if (!acquired && !check) { if (!tray) ActivateExisting(name); return 0; }
                    try
                    {
                        NodeEnvironment node;
                        using (ProcessJob probe = new ProcessJob()) node = NodeEnvironment.Detect(probe).GetAwaiter().GetResult();
                        string webview = CheckWebView();
                        if (check) { Console.WriteLine(Json.Write(new { ok = true, node = node.Version, nodePath = node.Executable, npmPath = node.Npm, abi = node.Abi, webview = webview })); return 0; }
                        log.Write("environment", "Node " + node.Version + " ABI " + node.Abi + "; WebView2 " + webview);
                        Application.EnableVisualStyles(); Application.SetCompatibleTextRenderingDefault(false);
                        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
                        using (DesktopContext app = new DesktopContext(home, name, node, log, tray))
                        {
                            Application.ThreadException += delegate(object sender, ThreadExceptionEventArgs e) { log.Write("ui-error", e.Exception.ToString()); app.ReportFatal(e.Exception); };
                            Application.Run(app);
                            restart = app.RestartRequested;
                        }
                    }
                    finally { if (acquired) mutex.ReleaseMutex(); }
                }
                if (restart)
                {
                    using (Process next = Process.Start(new ProcessStartInfo(Application.ExecutablePath) { UseShellExecute = false, WorkingDirectory = BaseDirectory })) { }
                }
                return 0;
            }
            catch (Exception e)
            {
                if (check || selfTest || fixture >= 0) Console.WriteLine(Json.Write(new { ok = false, error = e.Message }));
                else MessageBox.Show(e.Message, "Codex Stats — ошибка запуска", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }
        }
        private static string CheckWebView()
        {
            try { return CoreWebView2Environment.GetAvailableBrowserVersionString(); }
            catch (WebView2RuntimeNotFoundException) { throw new InvalidOperationException("Не найден Microsoft Edge WebView2 Runtime. Установите Evergreen Runtime (x64): https://developer.microsoft.com/microsoft-edge/webview2/ и снова откройте Codex Stats."); }
        }
        private static void ActivateExisting(string name)
        {
            // The first process might still be checking its environment. A bounded retry
            // prevents launching another install while its UI and pipe are being created.
            DateTime until = DateTime.UtcNow.AddSeconds(20);
            while (DateTime.UtcNow < until)
            {
                try { using (NamedPipeClientStream pipe = new NamedPipeClientStream(".", name, PipeDirection.Out)) { pipe.Connect(500); using (StreamWriter writer = new StreamWriter(pipe)) { writer.WriteLine("activate"); writer.Flush(); } } return; }
                catch (TimeoutException) { } catch (IOException) { Thread.Sleep(150); }
            }
            throw new InvalidOperationException("Другой экземпляр Codex Stats ещё запускается. Повторите открытие через несколько секунд.");
        }
    }

    internal sealed partial class DesktopContext : ApplicationContext
    {
        private const string LoadingUrl = "https://codex-stats.local/loading.html";
        private readonly Form form;
        private WebView2 web;
        private readonly string home, pipeName;
        private readonly NodeEnvironment node;
        private readonly LauncherLog log;
        private readonly ReleaseUpdater updater;
        private readonly TableLayoutPanel updateBar;
        private readonly Label updateLabel;
        private readonly Button updateButton;
        private readonly System.Windows.Forms.Timer stageTimer;
        private readonly object stageLock = new object();
        private object pendingStage;
        private string lastStage = "", serverOrigin;
        private TaskCompletionSource<bool> splashReady, dashboardReady;
        private bool closing, allowClose, shown, runActive, fatal, contextDisposed, browserExitedDuringLaunch;
        private ProcessJob job;
        private OwnedProcess server;
        private CancellationTokenSource runCancel;
        private NamedPipeServerStream pipe;
        private Task runTask, updateTask;
        private Task updateOperation;
        private Version runningVersion;
        private UpdateRelease releaseOffer;
        private string updatePhase, updateResult, updateError;
        private bool updatesClient;
        private System.Threading.Timer shutdownWatchdog;
        public bool RestartRequested { get; private set; }
        public DesktopContext(string home, string pipeName, NodeEnvironment node, LauncherLog log, bool tray)
        {
            this.home = home; this.pipeName = pipeName; this.node = node; this.log = log;
            Version assembly = typeof(Program).Assembly.GetName().Version;
            updater = new ReleaseUpdater(home, Path.Combine(Program.BaseDirectory, "app"), new Version(assembly.Major, assembly.Minor, assembly.Build), log);
            // Keep taskbar participation fixed for the lifetime of this HWND. Changing
            // ShowInTaskbar after WebView2 initialization recreates the Form handle and
            // can detach its browser controller. Until loading-ready the Form is hidden
            // (or fully transparent during the visibility fallback).
            form = new Form { Text = "Codex Stats", Width = 1180, Height = 820, MinimumSize = new Size(840, 600), BackColor = Color.FromArgb(13, 13, 21), StartPosition = FormStartPosition.CenterScreen, AutoScaleMode = AutoScaleMode.Dpi, ShowInTaskbar = true, Opacity = 0 };
            try { form.Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }
            RestoreBounds();
            updateBar = new TableLayoutPanel { Dock = DockStyle.Top, AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink, ColumnCount = 2, RowCount = 1, Padding = new Padding(16, 4, 16, 4), BackColor = Color.FromArgb(35, 33, 51), Visible = false };
            updateBar.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            updateBar.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            updateLabel = new Label { AutoSize = true, Anchor = AnchorStyles.Left, ForeColor = Color.WhiteSmoke };
            updateButton = new Button { AutoSize = true, FlatStyle = FlatStyle.Flat, ForeColor = Color.WhiteSmoke };
            updateButton.Click += UpdateButtonClicked;
            updateBar.Controls.Add(updateLabel, 0, 0); updateBar.Controls.Add(updateButton, 1, 0);
            form.Controls.Add(updateBar); MainForm = form;
            form.FormClosing += async delegate(object sender, FormClosingEventArgs e)
            {
                if (allowClose) return;
                e.Cancel = true;
                if (!closing) await CloseWindow(e.CloseReason == CloseReason.UserClosing);
            };
            form.FormClosed += delegate { log.Write("window-closed", "exiting application message loop"); ExitThread(); };
            IntPtr created = form.Handle;
            stageTimer = new System.Windows.Forms.Timer { Interval = 200 };
            stageTimer.Tick += delegate { FlushStage(); };
            ListenForActivation();
            form.BeginInvoke((Action)(async delegate { if (tray) await StartTray(); else OpenWindow(); }));
        }
        private async Task Initialize()
        {
            try
            {
                web = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = form.BackColor };
                form.Controls.Add(web);
                web.SendToBack();
                stageTimer.Start();
                string splash = Path.Combine(Program.BaseDirectory, "splash");
                if (!File.Exists(Path.Combine(splash, "loading.html"))) throw new InvalidOperationException("Не найден splash/loading.html. Распакуйте полный архив приложения.");
                Directory.CreateDirectory(Path.Combine(home, "WebView2"));
                log.Write("webview-environment", "creating private browser profile");
                CoreWebView2Environment environment = await Tasks.Timeout(CoreWebView2Environment.CreateAsync(null, Path.Combine(home, "WebView2")), TimeSpan.FromSeconds(30), CancellationToken.None, "WebView2 не подготовил профиль за 30 секунд. Проверьте доступ к папке данных.");
                if (closing) return;
                log.Write("webview-core", "initializing hidden control");
                // Hidden controls can delay CoreWebView2 creation. The fallback creates a
                // transparent window, still invisible until splash signals ready.
                System.Windows.Forms.Timer visibility = new System.Windows.Forms.Timer { Interval = 1200 };
                visibility.Tick += delegate { visibility.Stop(); if (!closing && !shown) form.Show(); };
                visibility.Start();
                try { await Tasks.Timeout(InitializeCore(environment), TimeSpan.FromSeconds(30), CancellationToken.None, "WebView2 не завершил инициализацию за 30 секунд."); }
                finally { visibility.Stop(); visibility.Dispose(); }
                if (closing) return;
                web.CoreWebView2.SetVirtualHostNameToFolderMapping("codex-stats.local", splash, CoreWebView2HostResourceAccessKind.DenyCors);
                web.CoreWebView2.Settings.AreDefaultContextMenusEnabled = false;
                web.CoreWebView2.Settings.AreDevToolsEnabled = false;
                web.CoreWebView2.Settings.IsStatusBarEnabled = false;
                web.CoreWebView2.Settings.IsZoomControlEnabled = true;
                web.CoreWebView2.WebMessageReceived += MessageReceived;
                web.CoreWebView2.NewWindowRequested += delegate(object sender, CoreWebView2NewWindowRequestedEventArgs e) { e.Handled = true; OpenExternal(e.Uri); };
                web.CoreWebView2.NavigationStarting += NavigationStarting;
                web.CoreWebView2.DownloadStarting += delegate(object sender, CoreWebView2DownloadStartingEventArgs e) { e.Cancel = true; };
                web.CoreWebView2.PermissionRequested += delegate(object sender, CoreWebView2PermissionRequestedEventArgs e) { e.State = CoreWebView2PermissionState.Deny; };
                web.CoreWebView2.ProcessFailed += delegate(object sender, CoreWebView2ProcessFailedEventArgs e)
                {
                    if (closing) return;
                    InvalidOperationException error = new InvalidOperationException("Процесс WebView2 завершился: " + e.ProcessFailedKind + ". Закройте приложение и повторите запуск.");
                    if (dashboardReady != null)
                    {
                        browserExitedDuringLaunch |= e.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited;
                        dashboardReady.TrySetException(error);
                    }
                    else ReportFatal(error);
                };
                await LoadSplash();
                if (closing) return;
                shown = true; form.Opacity = 1; form.Show(); Activate();
                log.Write("window-visible", Json.Write(new { handle = form.Handle.ToInt64(), visible = form.Visible, opacity = form.Opacity, showInTaskbar = form.ShowInTaskbar, clientWidth = web.ClientSize.Width, clientHeight = web.ClientSize.Height }));
                if (server != null && runningVersion != null)
                {
                    await LocalRequest("tray", "{\"background\":false}");
                    await NavigateDashboard(server.Completion, runCancel.Token);
                    log.Write("dashboard-ready", serverOrigin);
                    if (updateTask == null) updateTask = CheckForUpdates(runCancel.Token);
                }
                else { runTask = Run(); await runTask; }
                if (!closing && runningVersion != null) await RefreshTray();
            }
            catch (Exception e) { if (!closing) ReportFatal(e); }
        }
        private async Task<bool> InitializeCore(CoreWebView2Environment environment) { await web.EnsureCoreWebView2Async(environment); return true; }
        private async Task LoadSplash()
        {
            splashReady = new TaskCompletionSource<bool>();
            web.CoreWebView2.Navigate(LoadingUrl);
            await Tasks.Timeout(splashReady.Task, TimeSpan.FromSeconds(20), CancellationToken.None, "Загрузочная страница WebView2 не ответила. Проверьте целостность splash/loading.html.");
            log.Write("splash-ready", "DOM and images ready");
        }
        private async Task Run(bool background = false)
        {
            if (closing || runActive) return;
            runActive = true;
            updatesClient = false;
            runCancel = new CancellationTokenSource();
            CancellationToken cancel = runCancel.Token;
            Exception failure = null;
            try
            {
                foreach (LaunchPackage candidate in updater.Candidates())
                {
                    cancel.ThrowIfCancellationRequested();
                    if (background && candidate.Trial) continue;
                    if (!background && (web.Source == null || web.Source.AbsoluteUri != LoadingUrl)) await LoadSplash();
                    try
                    {
                        cancel.ThrowIfCancellationRequested();
                        updater.Begin(candidate);
                        await StartDashboard(candidate, cancel, background);
                        cancel.ThrowIfCancellationRequested();
                        updater.Confirm(candidate);
                        log.Write(background ? "tray-ready" : "dashboard-ready", serverOrigin);
                        runningVersion = candidate.Version;
                        updatePhase = updateResult = updateError = null;
                        releaseOffer = null;
                        MonitorServer(server.Completion, cancel);
                        if (!background) updateTask = CheckForUpdates(cancel);
                        return;
                    }
                    catch (Exception e)
                    {
                        cancel.ThrowIfCancellationRequested();
                        failure = e;
                        if (candidate.Downloaded) updater.Reject(candidate.Version, e.Message);
                        else log.Write("bundled-startup-error", e.ToString());
                    }
                    await StopFailedAttempt();
                    if (browserExitedDuringLaunch && candidate.Downloaded && !closing)
                    {
                        RestartRequested = true;
                        form.Close();
                        return;
                    }
                }
            }
            catch (Exception e) { if (cancel.IsCancellationRequested) return; failure = e; }
            finally { runActive = false; }
            if (failure != null && !closing) await ShowError(failure);
        }
        private async Task StartDashboard(LaunchPackage candidate, CancellationToken cancel, bool background)
        {
            browserExitedDuringLaunch = false;
            job = new ProcessJob();
            if (candidate.Trial) Stage("prepare", "Применяем обновление Codex Stats", "Версия " + candidate.Version);
            else Stage("prepare", "Подготавливаем Codex Stats", "Локальная статистика Windows и WSL");
            FlushStage();
            RuntimeInstaller installer = new RuntimeInstaller(home, candidate.Directory, node, job, log, Stage, cancel);
            string runtime = await installer.Prepare(); cancel.ThrowIfCancellationRequested();
            Stage("server", "Запускаем локальный сервер", "Подключаем локальный индекс");
            string instance = Guid.NewGuid().ToString("D");
            TaskCompletionSource<Dictionary<string, object>> ready = new TaskCompletionSource<Dictionary<string, object>>(TaskCreationOptions.RunContinuationsAsynchronously);
            Dictionary<string, string> env = new Dictionary<string, string>();
            env["CODEX_STATS_TRAY"] = background ? "1" : "0";
            env["CODEX_STATS_DESKTOP"] = "1"; env["CODEX_STATS_INSTANCE"] = instance; env["CODEX_STATS_PORT"] = "0"; env["CODEX_STATS_DATA_DIR"] = home;
            server = job.Start(node.Executable, new string[] { Path.Combine(runtime, "dist", "server", "main.js") }, runtime, env,
                delegate(string line)
                {
                    try
                    {
                        Dictionary<string, object> data = Json.Read(line);
                        if (Json.Text(data, "type") == "ready" && Json.Text(data, "instance") == instance) ready.TrySetResult(data);
                        else if (Json.Text(data, "type") == "error" && !String.IsNullOrWhiteSpace(Json.Text(data, "message")))
                        { log.Write("server-startup-error", line); ready.TrySetException(new InvalidOperationException(Json.Text(data, "message"))); }
                        else log.Write("server", line);
                    }
                    catch { log.Write("server", line); }
                }, delegate(string line) { log.Write("server-error", line); });
            OwnedProcess active = server;
            log.Write("server-start", Json.Write(new { pid = active.Id, instance = instance }));
            Task<int> lifetime = active.Completion;
            Task ignoredExitNotification = lifetime.ContinueWith(delegate(Task<int> exited) { ready.TrySetException(new InvalidOperationException("Сервер завершился до готовности. Подробности доступны в журнале.")); }, TaskScheduler.Default);
            Dictionary<string, object> info = await Tasks.Timeout(ready.Task, TimeSpan.FromSeconds(45), cancel, "Сервер не подтвердил готовность за 45 секунд. Подробности доступны в журнале.");
            int port, pid;
            if (!Int32.TryParse(Json.Text(info, "port"), out port) || port < 1 || port > 65535 || !Int32.TryParse(Json.Text(info, "pid"), out pid) || pid != active.Id) throw new InvalidOperationException("Сервер вернул неверные сведения о готовности.");
            serverOrigin = "http://127.0.0.1:" + port;
            await CheckHealth(serverOrigin, instance, pid, cancel);
            if (!background) await NavigateDashboard(lifetime, cancel);
        }
        private async Task NavigateDashboard(Task<int> lifetime, CancellationToken cancel)
        {
            Stage("open", "Открываем дэшборд", "Сервер готов, загружаем интерфейс"); FlushStage();
            TaskCompletionSource<bool> page = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            dashboardReady = page;
            EventHandler<CoreWebView2NavigationCompletedEventArgs> completed = delegate(object sender, CoreWebView2NavigationCompletedEventArgs e)
            {
                if (!e.IsSuccess && IsServerUrl(web.Source == null ? "" : web.Source.AbsoluteUri))
                    page.TrySetException(new InvalidOperationException("Не удалось открыть дэшборд: " + e.WebErrorStatus));
            };
            web.CoreWebView2.NavigationCompleted += completed;
            try
            {
                web.CoreWebView2.Navigate(serverOrigin + "/");
                await Tasks.Timeout(Task.WhenAny(page.Task, lifetime), TimeSpan.FromSeconds(30), cancel, "Дэшборд не подтвердил готовность за 30 секунд.");
                if (lifetime.IsCompleted) throw new InvalidOperationException("Локальный сервер завершился до открытия дэшборда.");
                await page.Task;
                if (browserExitedDuringLaunch) throw new InvalidOperationException("Процесс WebView2 завершился до подтверждения запуска приложения.");
            }
            finally { dashboardReady = null; web.CoreWebView2.NavigationCompleted -= completed; }
        }
        private async Task StopFailedAttempt()
        {
            serverOrigin = null;
            if (job != null) { job.Dispose(); job = null; }
            OwnedProcess failed = server; server = null;
            if (failed == null) return;
            using (failed)
            {
                await Tasks.Timeout(failed.Completion, TimeSpan.FromSeconds(5), CancellationToken.None, "Не удалось завершить локальный сервер предыдущей попытки.");
            }
        }
        private async Task CheckForUpdates(CancellationToken cancel)
        {
            try
            {
                while (!closing)
                {
                    cancel.ThrowIfCancellationRequested();
                    PublishUpdateStatus();
                    TimeSpan delay = updater.TimeUntilCheck;
                    if (delay > TimeSpan.Zero) await Task.Delay(delay, cancel);
                    else if (updatePhase != null) await updateOperation;
                    else
                    {
                        updateOperation = RunUpdate("checking", () => FindUpdate(false, cancel), cancel);
                        await updateOperation;
                    }
                }
            }
            catch (OperationCanceledException) { }
        }
        private async Task FindUpdate(bool manual, CancellationToken cancel)
        {
            releaseOffer = await updater.Check(runningVersion, manual, cancel);
            updateResult = "current";
        }

        private async Task RunUpdate(string phase, Func<Task> operation, CancellationToken cancel)
        {
            updatePhase = phase;
            updateError = null;
            PublishUpdateStatus();
            try { await operation(); }
            catch (Exception e)
            {
                if (!cancel.IsCancellationRequested)
                {
                    string action = phase == "checking" ? "check" : phase == "downloading" ? "download" : "decline";
                    string detail = String.Join(" → ", ErrorMessages(e));
                    log.Write("update-" + action + "-error", detail);
                    updateError = e is OperationCanceledException ? "Сервер обновлений не ответил вовремя." : detail;
                }
            }
            finally
            {
                updatePhase = null;
                if (!cancel.IsCancellationRequested) PublishUpdateStatus();
            }
        }

        private static IEnumerable<string> ErrorMessages(Exception error)
        {
            for (; error != null; error = error.InnerException) yield return error.Message;
        }

        private void PublishUpdateStatus()
        {
            if (closing || runningVersion == null) return;
            Version available = updater.Available(runningVersion);
            Version rolledBack = updater.RolledBackVersion;
            bool needsLauncher = available != null && updater.NeedsNewLauncher(available);
            bool showNativeAction = available != null && !updatesClient;
            if (showNativeAction)
            {
                updateLabel.Text = needsLauncher ? "Для Codex Stats " + available + " нужна новая оболочка" : "Обновление Codex Stats " + available + " готово";
                updateButton.Text = needsLauncher ? "Открыть релиз" : "Перезапустить";
                updateButton.Tag = needsLauncher;
            }
            else if (rolledBack != null) updateLabel.Text = "Не удалось запустить версию " + rolledBack + ". Открыта рабочая версия.";
            updateButton.Visible = showNativeAction;
            updateBar.Visible = showNativeAction || rolledBack != null;

            UpdateRelease offer = releaseOffer;
            bool showOffer = offer != null && (available == null || offer.Version.CompareTo(available) > 0);
            Version version = showOffer ? offer.Version : available;
            string status = updatePhase ?? (showOffer ? updater.IsRejected(offer.Version) ? "rejected" : "available" :
                available != null ? needsLauncher ? "launcher-required" : "ready" : updateResult ?? "idle");
            PostDashboardMessage(new { type = "updates-status", status,
                version = version == null ? null : version.ToString(), notes = showOffer ? offer.Notes : null, error = updateError });
        }

        private void PostDashboardMessage(object message)
        {
            if (!closing && web != null && web.CoreWebView2 != null && web.Source != null && IsServerUrl(web.Source.AbsoluteUri))
                web.CoreWebView2.PostWebMessageAsJson(Json.Write(message));
        }

        private async Task HandleUpdateMessage(string type)
        {
            if (type == "updates-status")
            {
                updatesClient = true;
                PublishUpdateStatus();
                return;
            }
            if (runningVersion == null) return;
            if (type == "updates-log")
            {
                try { PostDashboardMessage(new { type, entries = await Task.Run(() => log.ReadUpdates()) }); }
                catch (Exception e) { PostDashboardMessage(new { type, error = e.Message }); }
                return;
            }
            if (updatePhase != null) { PublishUpdateStatus(); return; }
            CancellationToken cancel = runCancel.Token;
            UpdateRelease offer = releaseOffer;
            Version pending = updater.Available(runningVersion);
            bool hasOffer = offer != null && (pending == null || offer.Version.CompareTo(pending) > 0);
            switch (type)
            {
                case "updates-check":
                    updateOperation = RunUpdate("checking", () => FindUpdate(true, cancel), cancel);
                    break;
                case "updates-install":
                    if (!hasOffer || updater.IsRejected(offer.Version)) { PublishUpdateStatus(); return; }
                    updateOperation = RunUpdate("downloading", () => updater.Stage(offer, cancel), cancel);
                    break;
                case "updates-decline":
                    if (!hasOffer || updater.IsRejected(offer.Version)) return;
                    updateOperation = RunUpdate("declining", () =>
                    {
                        updater.Decline(offer);
                        releaseOffer = null;
                        updateResult = "declined";
                        return Task.FromResult(true);
                    }, cancel);
                    break;
                case "updates-restart":
                    if (!hasOffer && pending != null && !updater.NeedsNewLauncher(pending))
                    { RestartRequested = true; form.Close(); }
                    return;
                case "updates-open-release":
                    if (!hasOffer && pending != null && updater.NeedsNewLauncher(pending))
                        OpenExternal(offer != null && offer.Version == pending ? offer.Page.AbsoluteUri : ReleaseUpdater.ReleasesPage);
                    return;
                default: return;
            }
            await updateOperation;
        }
        private void UpdateButtonClicked(object sender, EventArgs e)
        {
            if ((bool)updateButton.Tag) OpenExternal(ReleaseUpdater.ReleasesPage);
            else { RestartRequested = true; form.Close(); }
        }
        private async void MonitorServer(Task<int> lifetime, CancellationToken token)
        {
            Exception failure;
            try { int code = await lifetime; failure = new InvalidOperationException("Локальный сервер завершился с кодом " + code + ". Можно повторить запуск."); }
            catch (Exception e) { failure = e; }
            if (!closing && !token.IsCancellationRequested) await ShowError(failure);
        }
        private async Task CheckHealth(string origin, string instance, int pid, CancellationToken cancel)
        {
            using (HttpClientHandler handler = new HttpClientHandler { UseProxy = false, AllowAutoRedirect = false })
            using (HttpClient client = new HttpClient(handler) { Timeout = TimeSpan.FromSeconds(5) })
            using (HttpResponseMessage result = await client.GetAsync(origin + "/api/health", HttpCompletionOption.ResponseHeadersRead, cancel))
            {
                result.EnsureSuccessStatusCode();
                if (result.Content.Headers.ContentLength > 16384) throw new InvalidOperationException("Некорректный ответ проверки сервера.");
                string text = await Tasks.Timeout(result.Content.ReadAsStringAsync(), TimeSpan.FromSeconds(5), cancel, "Проверка сервера не ответила.");
                if (text.Length > 16384) throw new InvalidOperationException("Некорректный ответ проверки сервера.");
                Dictionary<string, object> health = Json.Read(text);
                if (Json.Text(health, "application") != "codex-stats" || Json.Text(health, "instance") != instance || Json.Text(health, "pid") != pid.ToString()) throw new InvalidOperationException("Проверка принадлежности сервера не пройдена.");
            }
        }
        private async Task ShowError(Exception error)
        {
            log.Write("startup-error", error.ToString());
            if (web == null) { ReportFatal(error); return; }
            updateBar.Hide();
            runningVersion = null;
            if (runCancel != null) runCancel.Cancel();
            if (job != null) { job.Dispose(); job = null; }
            if (closing) return;
            try
            {
                if (web.Source == null || !String.Equals(web.Source.AbsoluteUri, LoadingUrl, StringComparison.Ordinal)) await LoadSplash();
                lock (stageLock) pendingStage = new { type = "error", message = error.Message, details = "Журнал: " + log.PathName };
                FlushStage();
            }
            catch (Exception e) { ReportFatal(e); }
        }
        private void Stage(string key, string message, string details)
        {
            lock (stageLock)
            {
                pendingStage = new { type = "stage", stage = key, message = message, details = details };
                if (lastStage != key) { lastStage = key; log.Write("stage", key); }
            }
        }
        private void FlushStage()
        {
            if (closing || web == null || web.CoreWebView2 == null || web.Source == null || web.Source.AbsoluteUri != LoadingUrl) return;
            object pending;
            lock (stageLock) { pending = pendingStage; pendingStage = null; }
            if (pending != null) web.CoreWebView2.PostWebMessageAsJson(Json.Write(pending));
        }
        private async void MessageReceived(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            if (closing) return;
            bool fromSplash = String.Equals(e.Source, LoadingUrl, StringComparison.Ordinal);
            if (!fromSplash && !IsServerUrl(e.Source)) return;
            try
            {
                Dictionary<string, object> message = Json.Read(e.WebMessageAsJson);
                string type = Json.Text(message, "type");
                if (!fromSplash)
                {
                    if (type == "dashboard-ready" && dashboardReady != null) dashboardReady.TrySetResult(true);
                    else if (type == "tray-settings") await RefreshTray();
                    else if (type.StartsWith("updates-", StringComparison.Ordinal)) await HandleUpdateMessage(type);
                    return;
                }
                if (type == "loading-ready") { if (splashReady != null) splashReady.TrySetResult(true); }
                else if (type == "close") form.Close();
                else if (type == "logs") { if (File.Exists(log.PathName)) Process.Start(new ProcessStartInfo("notepad.exe", OwnedProcess.Quote(log.PathName)) { UseShellExecute = false }); }
                else if (type == "retry" && !runActive)
                {
                    if (updateOperation != null) await updateOperation;
                    if (server != null) { server.Dispose(); server = null; }
                    if (runCancel != null) runCancel.Dispose();
                    runTask = Run(); await runTask;
                }
            }
            catch (Exception error) { log.Write("bridge-error", error.Message); }
        }
        private bool IsServerUrl(string value)
        {
            Uri uri; return serverOrigin != null && Uri.TryCreate(value, UriKind.Absolute, out uri) && String.Equals(uri.GetLeftPart(UriPartial.Authority), serverOrigin, StringComparison.OrdinalIgnoreCase);
        }
        private void NavigationStarting(object sender, CoreWebView2NavigationStartingEventArgs e)
        {
            if (e.Uri == LoadingUrl || IsServerUrl(e.Uri) || e.Uri == "about:blank") return;
            e.Cancel = true; OpenExternal(e.Uri);
        }
        private static void OpenExternal(string value)
        {
            Uri uri;
            if (!Uri.TryCreate(value, UriKind.Absolute, out uri) || (uri.Scheme != Uri.UriSchemeHttps && uri.Scheme != Uri.UriSchemeHttp)) return;
            try { Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true }); } catch (Exception) { }
        }
        private async Task Shutdown()
        {
            closing = true;
            if (trayIcon != null) trayIcon.Visible = false;
            shutdownWatchdog = new System.Threading.Timer(delegate
            {
                // Last-resort protection against a blocked native WebView2 Dispose.
                // The OS also closes the non-inheritable job handle on forced exit.
                log.Write("shutdown-watchdog", "native cleanup exceeded 12 seconds; terminating the launcher");
                Native.TerminateProcess(Native.GetCurrentProcess(), 0);
            }, null, 12000, System.Threading.Timeout.Infinite);
            try
            {
                SaveBounds(); stageTimer.Stop();
                if (pipe != null) pipe.Dispose();
                if (runCancel != null) runCancel.Cancel();
                if (server != null)
                {
                    server.Send("{\"type\":\"shutdown\"}");
                    try { await Tasks.Timeout(server.Completion, TimeSpan.FromSeconds(3), CancellationToken.None, "shutdown"); } catch { }
                }
                if (job != null) { job.Dispose(); job = null; }
                log.Write("shutdown", "owned job closed");
                if (runTask != null) { try { await Tasks.Timeout(Complete(runTask), TimeSpan.FromSeconds(3), CancellationToken.None, "shutdown"); } catch { } }
                if (updateTask != null) { try { await Tasks.Timeout(Complete(updateTask), TimeSpan.FromSeconds(3), CancellationToken.None, "shutdown"); } catch { } }
                if (updateOperation != null) { try { await Tasks.Timeout(Complete(updateOperation), TimeSpan.FromSeconds(3), CancellationToken.None, "shutdown"); } catch { } }
            }
            catch (Exception e) { log.Write("shutdown-error", e.ToString()); }
            finally
            {
                // No cleanup error may leave the first FormClosing permanently
                // cancelled. In particular a broken stdin pipe is routine on exit.
                try { if (job != null) { job.Dispose(); job = null; } } catch (Exception e) { log.Write("job-dispose-error", e.Message); }
                log.Write("shutdown", "disposing process pipes");
                try { if (server != null) { server.Dispose(); server = null; } } catch (Exception e) { log.Write("pipe-dispose-error", e.Message); }
                allowClose = true; log.Write("shutdown", "closing the window");
                try { form.Close(); } catch (Exception e) { log.Write("window-close-error", e.ToString()); ExitThread(); }
            }
        }
        private static async Task<bool> Complete(Task task) { await task; return true; }
        public void ReportFatal(Exception error)
        {
            if (closing || fatal) return; fatal = true;
            log.Write("fatal", error.ToString());
            MessageBox.Show(form, error.Message + "\n\nЖурнал: " + log.PathName, "Codex Stats — ошибка", MessageBoxButtons.OK, MessageBoxIcon.Error);
            form.Close();
        }
        private void ListenForActivation()
        {
            Task.Run(async delegate
            {
                while (!closing)
                {
                    try
                    {
                        PipeSecurity security = new PipeSecurity();
                        security.SetAccessRuleProtection(true, false);
                        security.AddAccessRule(new PipeAccessRule(WindowsIdentity.GetCurrent().User, PipeAccessRights.ReadWrite, AccessControlType.Allow));
                        using (NamedPipeServerStream current = new NamedPipeServerStream(pipeName, PipeDirection.In, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 256, 256, security))
                        {
                            pipe = current;
                            if (closing) break;
                            await current.WaitForConnectionAsync();
                            using (StreamReader reader = new StreamReader(current))
                            {
                                char[] chars = new char[16];
                                int count = await Tasks.Timeout(reader.ReadAsync(chars, 0, chars.Length), TimeSpan.FromSeconds(2), CancellationToken.None, "activation");
                                if (new string(chars, 0, count).Trim() == "activate" && !closing) form.BeginInvoke((Action)OpenWindow);
                            }
                        }
                    }
                    catch (ObjectDisposedException) { if (closing) break; }
                    catch (Exception e) { if (!closing) log.Write("activation-error", e.Message); }
                }
            });
        }
        private void Activate()
        {
            if (closing || !shown) return;
            if (form.WindowState == FormWindowState.Minimized) form.WindowState = FormWindowState.Normal;
            form.Show(); form.Activate(); Native.SetForegroundWindow(form.Handle);
        }
        private void RestoreBounds()
        {
            try
            {
                Dictionary<string, object> bounds = Json.Read(File.ReadAllText(Path.Combine(home, "window.json")));
                Rectangle rect = new Rectangle(Convert.ToInt32(bounds["x"]), Convert.ToInt32(bounds["y"]), Convert.ToInt32(bounds["width"]), Convert.ToInt32(bounds["height"]));
                if (rect.Width >= 840 && rect.Height >= 600 && rect.Width < 16000 && rect.Height < 16000 && Screen.AllScreens.Any(delegate(Screen s) { Rectangle area = Rectangle.Intersect(s.WorkingArea, rect); return area.Width >= 200 && area.Height >= 100; }))
                { form.StartPosition = FormStartPosition.Manual; form.Bounds = rect; }
                if (Json.Text(bounds, "maximized") == "True") form.WindowState = FormWindowState.Maximized;
            }
            catch (Exception) { }
        }
        private void SaveBounds()
        {
            try
            {
                Rectangle bounds = form.WindowState == FormWindowState.Normal ? form.Bounds : form.RestoreBounds;
                File.WriteAllText(Path.Combine(home, "window.json"), Json.Write(new { x = bounds.X, y = bounds.Y, width = bounds.Width, height = bounds.Height, maximized = form.WindowState == FormWindowState.Maximized }));
            }
            catch (Exception e) { log.Write("bounds-error", e.Message); }
        }
        protected override void Dispose(bool disposing)
        {
            // ApplicationContext can be disposed by the message-loop teardown and
            // again by Program's using block. CancellationTokenSource.Cancel after
            // Dispose throws and would otherwise show an error MessageBox on exit.
            if (contextDisposed) return;
            contextDisposed = true;
            closing = true;
            if (disposing)
            {
                stageTimer.Dispose(); if (pipe != null) pipe.Dispose();
                if (job != null) { job.Dispose(); job = null; }
                CancellationTokenSource cancellation = runCancel; runCancel = null;
                if (cancellation != null)
                {
                    try { cancellation.Cancel(); } catch (ObjectDisposedException) { }
                    cancellation.Dispose();
                }
                log.Write("context-dispose", "disposing WebView2");
                if (trayIcon != null) trayIcon.Dispose();
                if (trayMenu != null) trayMenu.Dispose();
                try { if (web != null) web.Dispose(); } catch (Exception e) { log.Write("webview-dispose-error", e.Message); }
                log.Write("context-dispose", "disposing Form");
                try { form.Dispose(); } catch (Exception e) { log.Write("form-dispose-error", e.Message); }
            }
            base.Dispose(disposing);
            if (disposing)
            {
                log.Write("context-dispose", "complete");
                if (shutdownWatchdog != null) shutdownWatchdog.Dispose();
            }
        }
    }
}
