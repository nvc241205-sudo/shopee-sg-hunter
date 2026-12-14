using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace ShopeeSGHunterApp
{
    internal static class Program
    {
        private const string ServerHealthUrl = "http://127.0.0.1:8787/api/health";
        private const string ServerShutdownUrl = "http://127.0.0.1:8787/api/system/shutdown";
        private const string AppUrl = "http://localhost:8787";

        [STAThread]
        private static void Main()
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;

            using (var splash = new SplashForm())
            {
                splash.Show();
                Application.DoEvents();

                string errorToShow = null;
                var worker = new Thread(() =>
                {
                    try
                    {
                        RunBootstrap(splash);
                    }
                    catch (Exception ex)
                    {
                        errorToShow = ex.Message;
                    }
                    finally
                    {
                        try
                        {
                            splash.Invoke((Action)(() => splash.Close()));
                        }
                        catch { }
                    }
                });
                worker.IsBackground = true;
                worker.Start();

                Application.Run(splash);

                if (!string.IsNullOrEmpty(errorToShow))
                {
                    MessageBox.Show(
                        errorToShow,
                        "Shopee SG Hunter — Lỗi khởi động",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Error
                    );
                }
            }
        }

        private static void RunBootstrap(SplashForm splash)
        {
            string appRoot = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\', '/');
            string serverDir = Path.Combine(appRoot, "server");
            string serverEntry = Path.Combine(serverDir, "src", "index.js");
            string updaterScript = Path.Combine(serverDir, "src", "updater.js");

            if (!File.Exists(serverEntry))
            {
                throw new Exception("Không tìm thấy mã nguồn server tại:\n" + serverEntry + "\n\nHãy giải nén đầy đủ thư mục Shopee SG Hunter trước khi chạy.");
            }

            string nodeExe = FindNodeExecutable(appRoot);
            if (string.IsNullOrEmpty(nodeExe))
            {
                throw new Exception("Không tìm thấy Node.js (runtime\\node.exe hoặc Node.js hệ thống).\nVui lòng tải bản ShopeeSGHunter-Portable hoặc cài Node.js 22+.");
            }

            // 1. AUTO-UPDATE FROM GITHUB ON EVERY LAUNCH/RESTART
            bool didUpdate = false;
            string updatedVersion = "";
            if (File.Exists(updaterScript))
            {
                splash.SetStatus("Đang kiểm tra bản cập nhật mới nhất từ GitHub...");
                RunAutoUpdater(nodeExe, appRoot, updaterScript, splash, out didUpdate, out updatedVersion);
            }

            // 2. IF AN OLDER SERVER IS ALREADY RUNNING & WE JUST UPDATED (OR DISK VERSION DIFFERS), RESTART IT CLEANLY
            string healthBody = FetchServerHealthBody(1200);
            bool serverAlive = !string.IsNullOrEmpty(healthBody);
            string diskVersion = ReadDiskVersion(appRoot);
            bool versionMismatch = serverAlive && !string.IsNullOrEmpty(diskVersion) && !healthBody.Contains("\"version\":\"" + diskVersion + "\"");
            if (serverAlive && (didUpdate || versionMismatch))
            {
                string targetV = !string.IsNullOrEmpty(updatedVersion) ? updatedVersion : diskVersion;
                splash.SetStatus("Đã tải xong v" + targetV + " — đang khởi động lại lõi App...");
                TryShutdownRunningServer();
                for (int i = 0; i < 16; i++)
                {
                    Thread.Sleep(250);
                    if (!IsServerHealthy(500))
                    {
                        serverAlive = false;
                        break;
                    }
                }
            }

            // 3. START NODE SERVER SILENTLY IN BACKGROUND (NO BLACK CONSOLE WINDOW)
            if (!serverAlive)
            {
                splash.SetStatus(didUpdate
                    ? "Đang khởi chạy bản mới v" + updatedVersion + "..."
                    : "Đang khởi động Shopee SG Hunter...");

                var psi = new ProcessStartInfo
                {
                    FileName = nodeExe,
                    Arguments = "src/index.js",
                    WorkingDirectory = serverDir,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    WindowStyle = ProcessWindowStyle.Hidden
                };
                Process.Start(psi);

                bool ready = false;
                for (int i = 0; i < 60; i++)
                {
                    Thread.Sleep(250);
                    if (IsServerHealthy(800))
                    {
                        ready = true;
                        break;
                    }
                }
                if (!ready)
                {
                    throw new Exception("Server không phản hồi trên cổng 8787 sau 15 giây.\nHãy kiểm tra xem cổng 8787 có đang bị phần mềm khác chiếm dụng không.");
                }
            }

            // 4. OPEN CLEAN NATIVE DESKTOP APP WINDOW (FRAMELESS EDGE / CHROME --app MODE)
            splash.SetStatus("Đang mở giao diện ứng dụng...");
            OpenDesktopAppWindow(appRoot);
            Thread.Sleep(350);
        }

        private static string FindNodeExecutable(string appRoot)
        {
            string[] candidates = new[]
            {
                Path.Combine(appRoot, "runtime", "node.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "nodejs", "node.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "nodejs", "node.exe")
            };
            foreach (string c in candidates)
            {
                if (File.Exists(c)) return c;
            }

            // Search system PATH
            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string dir in pathEnv.Split(';'))
            {
                try
                {
                    string trimmed = dir.Trim().Trim('"');
                    if (string.IsNullOrEmpty(trimmed)) continue;
                    string p = Path.Combine(trimmed, "node.exe");
                    if (File.Exists(p)) return p;
                }
                catch { }
            }
            return null;
        }

        private static void RunAutoUpdater(
            string nodeExe,
            string appRoot,
            string updaterScript,
            SplashForm splash,
            out bool didUpdate,
            out string updatedVersion)
        {
            didUpdate = false;
            updatedVersion = "";
            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = nodeExe,
                    Arguments = "\"" + updaterScript + "\" --auto-update",
                    WorkingDirectory = appRoot,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    StandardOutputEncoding = Encoding.UTF8,
                    StandardErrorEncoding = Encoding.UTF8
                };

                using (var proc = Process.Start(psi))
                {
                    if (proc == null) return;
                    string line;
                    while ((line = proc.StandardOutput.ReadLine()) != null)
                    {
                        line = line.Trim();
                        if (line.StartsWith("STATUS:"))
                        {
                            splash.SetStatus(line.Substring("STATUS:".Length).Trim());
                        }
                        else if (line.StartsWith("UPDATED:"))
                        {
                            didUpdate = true;
                            updatedVersion = line.Substring("UPDATED:".Length).Trim();
                            splash.SetStatus("✓ Đã cập nhật tự động lên v" + updatedVersion + "!");
                        }
                        else if (line.StartsWith("UP_TO_DATE:"))
                        {
                            string v = line.Substring("UP_TO_DATE:".Length).Trim();
                            splash.SetStatus("✓ Đang dùng bản mới nhất v" + v);
                        }
                    }
                    proc.WaitForExit(30000);
                }
            }
            catch
            {
                // Never block app launch if offline or GitHub unreachable
            }
        }

        private static string FetchServerHealthBody(int timeoutMs)
        {
            try
            {
                var req = (HttpWebRequest)WebRequest.Create(ServerHealthUrl);
                req.Method = "GET";
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = timeoutMs;
                using (var resp = (HttpWebResponse)req.GetResponse())
                {
                    if ((int)resp.StatusCode != 200) return null;
                    using (var sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                    {
                        return sr.ReadToEnd();
                    }
                }
            }
            catch
            {
                return null;
            }
        }

        private static bool IsServerHealthy(int timeoutMs)
        {
            return !string.IsNullOrEmpty(FetchServerHealthBody(timeoutMs));
        }

        private static string ReadDiskVersion(string appRoot)
        {
            try
            {
                string vp = Path.Combine(appRoot, "version.json");
                if (!File.Exists(vp)) return "";
                string txt = File.ReadAllText(vp, Encoding.UTF8);
                int idx = txt.IndexOf("\"version\"");
                if (idx < 0) return "";
                int colon = txt.IndexOf(':', idx);
                int q1 = txt.IndexOf('"', colon + 1);
                int q2 = txt.IndexOf('"', q1 + 1);
                if (q1 > 0 && q2 > q1) return txt.Substring(q1 + 1, q2 - q1 - 1).Trim();
            }
            catch { }
            return "";
        }

        private static void TryShutdownRunningServer()
        {
            try
            {
                var req = (HttpWebRequest)WebRequest.Create(ServerShutdownUrl);
                req.Method = "POST";
                req.ContentLength = 0;
                req.Timeout = 1500;
                using (var resp = (HttpWebResponse)req.GetResponse())
                {
                }
            }
            catch { }
        }

        private static void OpenDesktopAppWindow(string appRoot)
        {
            string[] browsers = new[]
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "Microsoft", "Edge", "Application", "msedge.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Microsoft", "Edge", "Application", "msedge.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Google", "Chrome", "Application", "chrome.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "Google", "Chrome", "Application", "chrome.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Google", "Chrome", "Application", "chrome.exe")
            };

            string profileDir = Path.Combine(appRoot, "data", "app-window-profile");
            try { Directory.CreateDirectory(profileDir); } catch { }

            foreach (string browser in browsers)
            {
                if (File.Exists(browser))
                {
                    var psi = new ProcessStartInfo
                    {
                        FileName = browser,
                        Arguments = "--app=" + AppUrl + " --user-data-dir=\"" + profileDir + "\" --window-size=1420,900 --no-first-run --no-default-browser-check",
                        UseShellExecute = false
                    };
                    Process.Start(psi);
                    return;
                }
            }

            // Fallback to default browser if neither Edge nor Chrome found
            Process.Start(new ProcessStartInfo
            {
                FileName = AppUrl,
                UseShellExecute = true
            });
        }
    }

    internal sealed class SplashForm : Form
    {
        private readonly Label _statusLabel;

        public SplashForm()
        {
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(440, 178);
            BackColor = Color.FromArgb(255, 255, 255);
            TopMost = true;
            ShowInTaskbar = true;
            Text = "Shopee SG Hunter";

            var accentTop = new Panel
            {
                Dock = DockStyle.Top,
                Height = 5,
                BackColor = Color.FromArgb(37, 99, 235)
            };
            Controls.Add(accentTop);

            var badge = new Label
            {
                Text = "SG",
                Font = new Font("Segoe UI", 13F, FontStyle.Bold),
                ForeColor = Color.White,
                BackColor = Color.FromArgb(37, 99, 235),
                TextAlign = ContentAlignment.MiddleCenter,
                Bounds = new Rectangle(24, 28, 44, 44)
            };
            Controls.Add(badge);

            var title = new Label
            {
                Text = "Shopee SG Hunter",
                Font = new Font("Segoe UI", 15F, FontStyle.Bold),
                ForeColor = Color.FromArgb(15, 23, 42),
                AutoSize = true,
                Location = new Point(80, 26)
            };
            Controls.Add(title);

            var sub = new Label
            {
                Text = "AI Agent 5 Bước · Tự động cập nhật bản mới từ GitHub",
                Font = new Font("Segoe UI", 9F, FontStyle.Regular),
                ForeColor = Color.FromArgb(100, 116, 139),
                AutoSize = true,
                Location = new Point(82, 54)
            };
            Controls.Add(sub);

            _statusLabel = new Label
            {
                Text = "Đang khởi tạo ứng dụng...",
                Font = new Font("Segoe UI", 9.5F, FontStyle.Regular),
                ForeColor = Color.FromArgb(30, 41, 59),
                Bounds = new Rectangle(24, 96, 392, 24),
                AutoEllipsis = true
            };
            Controls.Add(_statusLabel);

            var bar = new ProgressBar
            {
                Style = ProgressBarStyle.Marquee,
                MarqueeAnimationSpeed = 24,
                Bounds = new Rectangle(24, 128, 392, 14)
            };
            Controls.Add(bar);

            Paint += (s, e) =>
            {
                using (var pen = new Pen(Color.FromArgb(226, 232, 240), 1))
                {
                    e.Graphics.DrawRectangle(pen, 0, 0, ClientSize.Width - 1, ClientSize.Height - 1);
                }
            };
        }

        public void SetStatus(string text)
        {
            if (IsDisposed) return;
            try
            {
                if (InvokeRequired)
                {
                    BeginInvoke((Action)(() =>
                    {
                        if (!IsDisposed) _statusLabel.Text = text ?? "";
                    }));
                }
                else
                {
                    _statusLabel.Text = text ?? "";
                }
            }
            catch { }
        }
    }
}
