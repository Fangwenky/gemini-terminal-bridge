// Gemini Terminal Bridge — Windows system tray host (C# 5 / .NET Framework 4.x).
// Compiled with Windows' built-in csc.exe (no Visual Studio or .NET SDK required).
// Keeps src\host.mjs running outside Gemini's task sandbox and restarts it on crash.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace GeminiTerminalBridge
{
    internal sealed class TrayContext : ApplicationContext
    {
        private const string AppName = "Gemini Terminal Bridge";
        private const string RunKeyPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string RunValueName = "GeminiTerminalBridge";

        private readonly NotifyIcon _tray;
        private readonly ToolStripMenuItem _statusItem;
        private readonly ToolStripMenuItem _startupItem;
        private readonly SynchronizationContext _uiContext;
        private readonly string _baseDir;
        private readonly string _logPath;
        private readonly string _dcConfigPath;
        private readonly string _nodePath;
        private readonly string _hostScript;
        private readonly object _logLock = new object();
        private readonly List<DateTime> _restarts = new List<DateTime>();

        private Process _worker;
        private bool _stopping;

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool DestroyIcon(IntPtr hIcon);

        public TrayContext()
        {
            _uiContext = SynchronizationContext.Current ?? new WindowsFormsSynchronizationContext();
            _baseDir = AppDomain.CurrentDomain.BaseDirectory;
            _logPath = Path.Combine(_baseDir, "host.log");
            _dcConfigPath = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                ".claude-server-commander",
                "config.json"
            );

            Dictionary<string, string> cfg = LoadConfig(Path.Combine(_baseDir, "tray.conf"));
            _nodePath = cfg.ContainsKey("node") ? cfg["node"] : "node.exe";
            _hostScript = cfg.ContainsKey("host") ? cfg["host"] : "";

            _statusItem = new ToolStripMenuItem("○ 服务未运行");
            _statusItem.Enabled = false;

            _startupItem = new ToolStripMenuItem("登录时启动", null, OnToggleStartup);
            _startupItem.CheckOnClick = false;

            ContextMenuStrip menu = new ContextMenuStrip();
            menu.Items.Add(_statusItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(new ToolStripMenuItem("重启服务", null, OnRestart));
            menu.Items.Add(new ToolStripMenuItem("编辑命令白/黑名单 (Desktop Commander)", null, OnOpenDCConfig));
            menu.Items.Add(new ToolStripMenuItem("查看日志", null, OnOpenLog));
            menu.Items.Add(_startupItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(new ToolStripMenuItem("退出", null, OnQuit));
            menu.Opening += delegate { RefreshStatus(); };

            _tray = new NotifyIcon();
            _tray.Icon = CreateTrayIcon();
            _tray.Text = AppName;
            _tray.ContextMenuStrip = menu;
            _tray.Visible = true;

            StartWorker();
            RefreshStatus();
        }

        private static Dictionary<string, string> LoadConfig(string path)
        {
            Dictionary<string, string> result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            if (!File.Exists(path)) return result;
            foreach (string raw in File.ReadAllLines(path, Encoding.UTF8))
            {
                string line = raw.Trim();
                if (line.Length == 0 || line.StartsWith("#")) continue;
                int eq = line.IndexOf('=');
                if (eq > 0)
                {
                    result[line.Substring(0, eq).Trim()] = line.Substring(eq + 1).Trim();
                }
            }
            return result;
        }

        private static Icon CreateTrayIcon()
        {
            using (Bitmap bmp = new Bitmap(32, 32))
            using (Graphics g = Graphics.FromImage(bmp))
            using (SolidBrush bg = new SolidBrush(Color.FromArgb(24, 24, 27)))
            using (Pen border = new Pen(Color.FromArgb(96, 165, 250), 2f))
            using (Font font = new Font("Consolas", 13f, FontStyle.Bold, GraphicsUnit.Pixel))
            using (SolidBrush fg = new SolidBrush(Color.White))
            {
                g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
                g.FillRectangle(bg, 1, 1, 30, 30);
                g.DrawRectangle(border, 1, 1, 29, 29);
                g.DrawString(">_", font, fg, new PointF(4f, 8f));
                IntPtr hIcon = bmp.GetHicon();
                try
                {
                    return (Icon)Icon.FromHandle(hIcon).Clone();
                }
                finally
                {
                    DestroyIcon(hIcon);
                }
            }
        }

        private bool IsWorkerRunning()
        {
            try
            {
                return _worker != null && !_worker.HasExited;
            }
            catch
            {
                return false;
            }
        }

        private void RefreshStatus()
        {
            _statusItem.Text = IsWorkerRunning() ? "● 服务运行中" : "○ 服务未运行";
            _startupItem.Checked = IsStartupEnabled();
        }

        private static bool IsStartupEnabled()
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(RunKeyPath, false))
                {
                    return key != null && key.GetValue(RunValueName) != null;
                }
            }
            catch
            {
                return false;
            }
        }

        private void OnToggleStartup(object sender, EventArgs e)
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.CreateSubKey(RunKeyPath))
                {
                    if (key == null) return;
                    if (IsStartupEnabled())
                    {
                        key.DeleteValue(RunValueName, false);
                    }
                    else
                    {
                        key.SetValue(RunValueName, "\"" + Application.ExecutablePath + "\"");
                    }
                }
            }
            catch (Exception ex)
            {
                MessageBox.Show(ex.Message, AppName, MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
            RefreshStatus();
        }

        private void OnRestart(object sender, EventArgs e)
        {
            _restarts.Clear();
            StartWorker();
        }

        private void OnOpenDCConfig(object sender, EventArgs e)
        {
            try
            {
                string dir = Path.GetDirectoryName(_dcConfigPath);
                if (!Directory.Exists(dir)) Directory.CreateDirectory(dir);
                if (!File.Exists(_dcConfigPath))
                {
                    File.WriteAllText(_dcConfigPath, "{\r\n  \"blockedCommands\": [\"format\", \"shutdown\", \"diskpart\"]\r\n}\r\n", Encoding.UTF8);
                }
                Process.Start(new ProcessStartInfo(_dcConfigPath) { UseShellExecute = true });
            }
            catch (Exception ex)
            {
                Log("failed to open config: " + ex.Message);
            }
        }

        private void OnOpenLog(object sender, EventArgs e)
        {
            try
            {
                if (!File.Exists(_logPath)) File.WriteAllText(_logPath, "", Encoding.UTF8);
                Process.Start(new ProcessStartInfo(_logPath) { UseShellExecute = true });
            }
            catch (Exception ex)
            {
                Log("failed to open log: " + ex.Message);
            }
        }

        private void OnQuit(object sender, EventArgs e)
        {
            _stopping = true;
            StopWorker();
            _tray.Visible = false;
            _tray.Dispose();
            ExitThread();
        }

        private void StopWorker()
        {
            Process current = _worker;
            _worker = null;
            if (current == null) return;
            try
            {
                if (!current.HasExited)
                {
                    // Kill process tree so the Desktop Commander child does not become orphaned.
                    Process killer = Process.Start(new ProcessStartInfo
                    {
                        FileName = "taskkill.exe",
                        Arguments = "/PID " + current.Id + " /T /F",
                        CreateNoWindow = true,
                        UseShellExecute = false
                    });
                    if (killer != null) killer.WaitForExit(3000);
                }
            }
            catch
            {
                try { current.Kill(); } catch { }
            }
            finally
            {
                current.Dispose();
            }
        }

        private void StartWorker()
        {
            StopWorker();
            if (string.IsNullOrEmpty(_hostScript) || !File.Exists(_hostScript))
            {
                Log("host script missing: " + _hostScript);
                RefreshStatus();
                return;
            }

            Process child = new Process();
            child.StartInfo.FileName = _nodePath;
            child.StartInfo.Arguments = "\"" + _hostScript + "\"";
            child.StartInfo.WorkingDirectory = Path.GetDirectoryName(Path.GetDirectoryName(_hostScript));
            child.StartInfo.UseShellExecute = false;
            child.StartInfo.CreateNoWindow = true;
            child.StartInfo.RedirectStandardOutput = true;
            child.StartInfo.RedirectStandardError = true;
            child.StartInfo.StandardOutputEncoding = Encoding.UTF8;
            child.StartInfo.StandardErrorEncoding = Encoding.UTF8;
            child.EnableRaisingEvents = true;

            child.OutputDataReceived += delegate(object s, DataReceivedEventArgs args)
            {
                if (args.Data != null) AppendRawLog(args.Data);
            };
            child.ErrorDataReceived += delegate(object s, DataReceivedEventArgs args)
            {
                if (args.Data != null) AppendRawLog(args.Data);
            };
            child.Exited += delegate
            {
                _uiContext.Post(delegate { OnWorkerExited(child); }, null);
            };

            try
            {
                child.Start();
                child.BeginOutputReadLine();
                child.BeginErrorReadLine();
                _worker = child;
                Log("host started pid " + child.Id);
            }
            catch (Exception ex)
            {
                Log("host failed to start: " + ex.Message);
                child.Dispose();
            }
            RefreshStatus();
        }

        private void OnWorkerExited(Process exited)
        {
            if (_stopping || !ReferenceEquals(exited, _worker)) return;
            int code = -1;
            try { code = exited.ExitCode; } catch { }
            Log("host exited with status " + code);

            DateTime cutoff = DateTime.UtcNow.AddSeconds(-60);
            _restarts.RemoveAll(delegate(DateTime t) { return t < cutoff; });
            _restarts.Add(DateTime.UtcNow);
            if (_restarts.Count <= 5)
            {
                System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
                timer.Interval = 1000;
                timer.Tick += delegate
                {
                    timer.Stop();
                    timer.Dispose();
                    if (!_stopping) StartWorker();
                };
                timer.Start();
            }
            RefreshStatus();
        }

        private void Log(string message)
        {
            AppendRawLog("[app " + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "] " + message);
        }

        private void AppendRawLog(string line)
        {
            lock (_logLock)
            {
                try
                {
                    File.AppendAllText(_logPath, line + Environment.NewLine, Encoding.UTF8);
                }
                catch { }
            }
        }
    }

    internal static class Program
    {
        [STAThread]
        private static void Main()
        {
            bool createdNew;
            using (Mutex mutex = new Mutex(true, @"Local\GeminiTerminalBridgeSingleInstance", out createdNew))
            {
                if (!createdNew) return;
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new TrayContext());
            }
        }
    }
}
