using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace WinZoneTrigger
{
    internal static class DesktopBridge
    {
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
        public static int Run(string[] args)
        {
            int index = Array.IndexOf(args, "--desktop-bridge");
            if (index < 0 || args.Length < index + 3) return 2;
            string output = args[index + 2];
            try
            {
                string input = File.ReadAllText(args[index + 1], Encoding.UTF8);
                // JavaScriptSerializer recognizes legacy dates only with escaped slashes.
                // Rust/JSON.stringify emit ordinary slashes when round-tripping the same value.
                input = Regex.Replace(input, "\"/Date\\((-?\\d+)\\)/\"", "\"\\/Date($1)\\/\"");
                var request = Json.Deserialize<BridgeRequest>(input);
                object result = Execute(request);
                File.WriteAllText(output, Json.Serialize(new { Ok = true, Result = result }), new UTF8Encoding(false));
                return 0;
            }
            catch (Exception ex)
            {
                File.WriteAllText(output, Json.Serialize(new { Ok = false, Error = ex.Message }), new UTF8Encoding(false));
                return 1;
            }
        }

        private static object Execute(BridgeRequest request)
        {
            switch (request.Operation)
            {
                case "load":
                    var snapshot = ConfigStore.WithLock(() => new { Config = ReadStrict(), Revision = Revision() });
                    return new { snapshot.Config, snapshot.Revision, Startup = StartupManager.IsEnabled() };
                case "pause":
                case "save":
                    return ConfigStore.WithLock(delegate
                    {
                        if (request.Revision != Revision()) throw new InvalidOperationException("다른 화면에서 설정이 변경되었습니다. 다시 불러온 후 저장하세요.");
                        if (request.Operation == "pause")
                        {
                            request.Config = ReadStrict();
                            if (request.Query == "resume") request.Config.AutomationPausedUntilUtc = null;
                            else if (request.Query == "today") request.Config.AutomationPausedUntilUtc = DateTime.Today.AddDays(1).ToUniversalTime();
                            else if (request.Query == "30" || request.Query == "60") request.Config.AutomationPausedUntilUtc = DateTime.UtcNow.AddMinutes(int.Parse(request.Query));
                            else throw new InvalidOperationException("지원하지 않는 정지 시간입니다.");
                        }
                        if (request.Operation == "save") Validate(request.Config);
                        ConfigStore.Save(request.Config);
                        return new { Config = request.Config, Revision = Revision() };
                    });
                case "scan":
                    if (request.Location) return new { Location = LocationLocator.GetCurrentLocation() };
                    var networks = WifiLocator.GetVisibleNetworks(true).OrderByDescending(n => n.SignalQuality).ToList();
                    return new { Networks = networks };
                case "run-now":
                    return ConfigStore.WithLock(delegate
                    {
                        var revision = Revision();
                        if (request.Revision != null && request.Revision != revision)
                            throw new InvalidOperationException("설정이 변경되었습니다. 다시 불러온 후 실행하세요.");
                        AppConfig saved = ReadStrict();
                        if (saved.IsAutomationPaused()) throw new InvalidOperationException("자동화를 먼저 재개하세요.");
                        if (!saved.Zones.Any(z => z.Id == request.ZoneId && z.Enabled)) throw new InvalidOperationException("운영 중인 위치를 선택하세요.");
                        var path = Path.Combine(ConfigStore.ConfigDirectory, "manual-run.json");
                        if (File.Exists(path) && DateTime.UtcNow - File.GetLastWriteTimeUtc(path) < TimeSpan.FromMinutes(2))
                            throw new InvalidOperationException("이전 실행 요청이 대기 중입니다. 잠시 후 다시 시도하세요.");
                        AtomicFile.Write(path, Json.Serialize(new ManualRunRequest { ZoneId = request.ZoneId, RequestedAtUtc = DateTime.UtcNow, Revision = revision }));
                        return "저장된 위치·시간 조건을 확인한 뒤 실행합니다. 활동 기록에서 결과를 확인하세요.";
                    });
                case "audio-status": return AudioController.Read();
                case "network-health":
                    var health = new WifiRecoveryState();
                    health.ConnectedSsid = string.Join(", ", WifiLocator.GetVisibleNetworks(false).Where(n => n.Connected).Select(n => n.Ssid).ToArray());
                    health.CheckedAt = DateTime.Now;
                    NetworkHealth.Read(health);
                    return health;
                case "new-zone": return ZoneRule.CreateDefault("새 위치");
                case "apps": return AppLauncher.FindInstalledApps(request.Query ?? "", 200, true);
                case "pick-file":
                    Application.EnableVisualStyles();
                    using (OpenFileDialog picker = new OpenFileDialog { Filter = "앱 및 바로가기|*.exe;*.lnk;*.cmd;*.bat|모든 파일|*.*" })
                        return picker.ShowDialog() == DialogResult.OK ? picker.FileName : "";
                case "startup":
                    StartupManager.SetEnabled(request.Enabled, ReadStrict().StartMinimized);
                    return StartupManager.IsEnabled();
                default: throw new InvalidOperationException("지원하지 않는 작업입니다.");
            }
        }

        private static AppConfig ReadStrict()
        {
            if (!File.Exists(ConfigStore.ConfigPath)) return AppConfig.CreateDefault();
            return ConfigStore.ReadStrict();
        }

        internal static string Revision()
        {
            if (!File.Exists(ConfigStore.ConfigPath)) return "missing";
            using (SHA256 hash = SHA256.Create()) return Convert.ToBase64String(hash.ComputeHash(File.ReadAllBytes(ConfigStore.ConfigPath)));
        }

        internal static void Validate(AppConfig config)
        {
            if (config == null || config.Zones == null || config.Zones.Any(z => z == null)) throw new InvalidOperationException("위치 설정을 확인하세요.");
            if (config.Zones.Any(z => string.IsNullOrWhiteSpace(z.Id)) || config.Zones.Select(z => z.Id).Distinct(StringComparer.OrdinalIgnoreCase).Count() != config.Zones.Count) throw new InvalidOperationException("위치 ID가 중복되었습니다.");
            if (config.ManualOverrideMinutes < 1 || config.ManualOverrideMinutes > 1440) throw new InvalidOperationException("수동 변경 유지 시간은 1~1440분입니다.");
            if (config.DefaultBrightnessPercent < 1 || config.DefaultBrightnessPercent > 100)
                throw new InvalidOperationException("기본 밝기는 1~100%입니다.");
            if (config.BrightnessPeriods != null && config.BrightnessPeriods.Any(p => p == null || p.StartMinuteOfDay < 0 || p.StartMinuteOfDay > 1439 || p.BrightnessPercent < 1 || p.BrightnessPercent > 100))
                throw new InvalidOperationException("밝기 일정의 시간과 밝기를 확인하세요.");
            if (config.BrightnessPeriods != null && config.BrightnessPeriods.Where(p => p.Enabled).GroupBy(p => p.StartMinuteOfDay).Any(g => g.Count() > 1))
                throw new InvalidOperationException("같은 시작 시간의 밝기 일정이 중복되었습니다.");
            foreach (ZoneRule z in config.Zones)
            {
                if (z.ScanIntervalSeconds < 5 || z.ScanIntervalSeconds > 3600)
                    throw new InvalidOperationException(z.Name + " 위치 확인 주기는 5~3600초입니다.");
                if (z.WifiPriority < 0 || z.WifiPriority > 100 || z.WifiRecoveryIntervalSeconds < 30 || z.WifiRecoveryIntervalSeconds > 3600)
                    throw new InvalidOperationException(z.Name + " Wi-Fi 우선순위는 0~100, 확인 주기는 30~3600초입니다.");
                if (z.ConnectWifiEnabled == true && string.IsNullOrWhiteSpace(z.ConnectProfile))
                    throw new InvalidOperationException(z.Name + " 진입 시 연결할 Windows 프로필을 선택하세요.");
                if (z.AppWatchItems != null)
                {
                    var ids = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                    foreach (var item in z.AppWatchItems)
                    {
                        if (item == null || string.IsNullOrWhiteSpace(item.Id) || !ids.Add(item.Id))
                            throw new InvalidOperationException(z.Name + " 앱 감시 항목의 ID를 확인하세요.");
                        if (item.Enabled && (string.IsNullOrWhiteSpace(item.LaunchTarget) || string.IsNullOrWhiteSpace(item.ProcessName)))
                            throw new InvalidOperationException(z.Name + " 앱 감시의 실행 대상과 프로세스 이름을 입력하세요.");
                        if ((item.IntervalUnit != "Hours" && item.IntervalUnit != "Minutes") || item.IntervalValue < 1 ||
                            item.IntervalValue > (item.IntervalUnit == "Hours" ? 168 : 10080))
                            throw new InvalidOperationException(z.Name + " 앱 감시 주기는 1분~7일입니다.");
                    }
                }
                if (z.VolumePercent < 0 || z.VolumePercent > 100) throw new InvalidOperationException("볼륨은 0~100%입니다.");
                if (z.ScheduleEnabled && (z.ScheduleDays <= 0 || z.ScheduleDays > 127 || z.ScheduleStartMinute < 0 || z.ScheduleStartMinute > 1439 || z.ScheduleEndMinute < 0 || z.ScheduleEndMinute > 1439))
                    throw new InvalidOperationException(z.Name + ": 실행할 요일과 시간을 확인하세요.");
                if (string.IsNullOrWhiteSpace(z.Name)) throw new InvalidOperationException("위치 이름을 입력하세요.");
                if (z.UseCoordinates && (double.IsNaN(z.Latitude) || double.IsNaN(z.Longitude) || Math.Abs(z.Latitude) > 90 || Math.Abs(z.Longitude) > 180 || z.RadiusMeters <= 0 || z.RadiusMeters > 100000))
                    throw new InvalidOperationException(z.Name + ": 좌표와 반경을 확인하세요.");
                if (z.WifiRecoveryEnabled)
                {
                    if (string.IsNullOrWhiteSpace(z.ConnectProfile) || string.IsNullOrWhiteSpace(z.ConnectSsid)) throw new InvalidOperationException(z.Name + ": 복구할 Wi-Fi와 저장된 프로필을 선택하세요.");
                    if (!z.UseCoordinates && !(z.UseWifiCondition.GetValueOrDefault(false) && z.NearbySsids != null && z.NearbySsids.Any(ssid => !string.IsNullOrWhiteSpace(ssid)))) throw new InvalidOperationException(z.Name + ": 먼저 위치 감지 조건을 설정하세요.");
                }
            }
            config.Normalize();
        }

        private sealed class BridgeRequest
        {
            public string Operation { get; set; }
            public string ZoneId { get; set; }
            public AppConfig Config { get; set; }
            public string Revision { get; set; }
            public string Query { get; set; }
            public bool Location { get; set; }
            public bool Enabled { get; set; }
        }
    }
}
