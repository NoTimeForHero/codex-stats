using System;
using System.Collections.Generic;
using System.Net.Http;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace CodexStats.Desktop
{
    internal sealed partial class DesktopContext
    {
        private NotifyIcon trayIcon;
        private ContextMenuStrip trayMenu;
        private ToolStripMenuItem trayState, trayTime, traySync;
        private bool startingTray, openRequested, opening, hiding;

        private void CreateTray()
        {
            if (trayIcon != null) return;
            trayMenu = new ContextMenuStrip();
            trayState = new ToolStripMenuItem("Подготовка…") { Enabled = false };
            trayTime = new ToolStripMenuItem("Синхронизации ещё не было") { Enabled = false };
            trayMenu.Items.Add(trayState);
            trayMenu.Items.Add(trayTime);
            trayMenu.Items.Add(new ToolStripSeparator());
            trayMenu.Items.Add("Открыть статистику", null, delegate { OpenWindow(); });
            traySync = new ToolStripMenuItem("Синхронизировать сейчас") { Enabled = false };
            traySync.Click += async delegate
            {
                if (closing || serverOrigin == null) return;
                try { await LocalRequest("sync", "{}"); }
                catch (Exception e) { log.Write("tray-sync-error", e.Message); }
            };
            trayMenu.Items.Add(traySync);
            trayMenu.Items.Add(new ToolStripSeparator());
            trayMenu.Items.Add("Выход", null, async delegate { if (!closing) await Shutdown(); });
            trayMenu.Opened += async delegate { await RefreshTray(); };
            trayIcon = new NotifyIcon { Text = "Codex Stats", Icon = form.Icon, ContextMenuStrip = trayMenu, Visible = true };
            trayIcon.DoubleClick += delegate { OpenWindow(); };
        }

        private async Task<Dictionary<string, object>> LocalRequest(string route, string body)
        {
            using (HttpClientHandler handler = new HttpClientHandler { UseProxy = false, AllowAutoRedirect = false })
            using (HttpClient client = new HttpClient(handler) { Timeout = TimeSpan.FromSeconds(5) })
            using (HttpRequestMessage request = new HttpRequestMessage(body == null ? HttpMethod.Get : HttpMethod.Post, serverOrigin + "/api/" + route))
            {
                if (body != null) request.Content = new StringContent(body, Encoding.UTF8, "application/json");
                using (HttpResponseMessage response = await client.SendAsync(request))
                {
                    response.EnsureSuccessStatusCode();
                    return Json.Read(await response.Content.ReadAsStringAsync());
                }
            }
        }

        private async Task<bool> ReadTrayStatus()
        {
            if (serverOrigin == null) return false;
            Dictionary<string, object> status = await LocalRequest("tray", null);
            bool enabled = Json.Text(status, "enabled") == "True";
            if (closing) return false;
            if (enabled) CreateTray();
            if (trayIcon != null)
            {
                trayIcon.Visible = enabled || !shown;
                bool busy = Json.Text(status, "busy") == "True";
                bool error = Json.Text(status, "error") != "";
                long at;
                bool synced = Int64.TryParse(Json.Text(status, "lastSync"), out at);
                trayState.Text = !enabled ? "Только локальный сбор" : busy ? "Синхронизация…" :
                    error ? "Ошибка синхронизации" : synced ? "Сервер доступен" : "Ожидание синхронизации";
                trayTime.Text = synced ? "Последний обмен " + DateTimeOffset.FromUnixTimeMilliseconds(at).LocalDateTime.ToString("g") : "Синхронизации ещё не было";
                trayTime.Visible = enabled;
                traySync.Enabled = enabled && !busy;
            }
            return enabled;
        }

        private async Task StartTray()
        {
            CreateTray();
            startingTray = true;
            try
            {
                runTask = Run(true);
                await runTask;
                if (!closing && runningVersion != null) await RefreshTray();
            }
            catch (Exception e) { if (!closing) ReportFatal(e); }
            finally { startingTray = false; }
            if (openRequested && !closing) OpenWindow();
        }

        private async Task RefreshTray()
        {
            try { await ReadTrayStatus(); }
            catch (Exception e) { log.Write("tray-error", e.Message); }
        }

        private async void OpenWindow()
        {
            if (closing || opening || hiding) return;
            if (startingTray) { openRequested = true; return; }
            if (web != null) { Activate(); return; }
            opening = true;
            try
            {
                // Pending payloads must pass the normal dashboard readiness test.
                Version pending = runningVersion == null ? null : updater.Available(runningVersion);
                if (pending != null && !updater.NeedsNewLauncher(pending))
                {
                    RestartRequested = true;
                    await Shutdown();
                    return;
                }
                await Initialize();
            }
            catch (Exception e) { if (!closing) ReportFatal(e); }
            finally { opening = false; }
        }

        private async Task CloseWindow(bool userClose)
        {
            if (closing || hiding) return;
            if (userClose && !RestartRequested && !fatal && !runActive && !opening && runningVersion != null)
            {
                hiding = true;
                try
                {
                    if (await ReadTrayStatus() && !closing)
                    {
                        await LocalRequest("tray", "{\"background\":true}");
                        if (closing) return;
                        SaveBounds();
                        shown = false;
                        form.Hide();
                        form.Opacity = 0;
                        stageTimer.Stop();
                        web.Dispose();
                        web = null;
                        log.Write("tray-hidden", "WebView2 released");
                        return;
                    }
                }
                catch (Exception e) { log.Write("tray-error", e.Message); }
                finally { hiding = false; }
            }
            if (!closing) await Shutdown();
        }
    }
}
