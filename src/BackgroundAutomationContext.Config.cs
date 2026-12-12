using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;

namespace WinZoneTrigger
{
    internal sealed partial class BackgroundAutomationContext
    {
        private int GetShortestConditionScanIntervalSeconds()
        {
            List<int> intervals = _config.Zones
                .Where(z => z.Enabled && (z.MonitoringEnabled.GetValueOrDefault(false) || z.WifiRecoveryEnabled || z.RestoreAudioOnExit || z.ScheduleEnabled || z.GetEnabledAppWatchItems().Any()))
                .Select(z => z.ScanIntervalSeconds < 5 ? 30 : z.ScanIntervalSeconds)
                .ToList();
            return intervals.Count == 0 ? 30 : intervals.Min();
        }

        private static string QuoteCommandArgument(string value)
        {
            return "\"" + (value ?? "").Replace("\"", "\\\"") + "\"";
        }

        private bool ReloadConfigIfChanged()
        {
            try
            {
                DateTime lastWriteUtc = File.Exists(ConfigStore.ConfigPath)
                    ? File.GetLastWriteTimeUtc(ConfigStore.ConfigPath)
                    : DateTime.MinValue;
                if (lastWriteUtc == _configLastWriteUtc && !_retryConfig)
                {
                    return false;
                }

                LoadConfigFromDisk("변경 감지", true);
                ApplyBrightnessSchedule("설정 변경 화면 밝기 일정");
                ResetTimers();
                return true;
            }
            catch (Exception ex)
            {
                DiagnosticsLog.Write("백그라운드 설정 변경 확인 실패", ex);
                return false;
            }
        }

        private bool _retryConfig;
        private bool _pendingConditionCheck;

        private void LoadConfigFromDisk(string reason, bool resetState)
        {
            var previous = _config;
            try
            {
                // Read the timestamp first so a simultaneous save is seen on the next tick.
                if (!resetState && !File.Exists(ConfigStore.ConfigPath)) ConfigStore.Load();
                _configLastWriteUtc = File.GetLastWriteTimeUtc(ConfigStore.ConfigPath);
                _config = ConfigStore.ReadStrict();
                _retryConfig = false;
            }
            catch (Exception ex)
            {
                _config = ConfigStore.Inactive();
                _retryConfig = true;
                DiagnosticsLog.WriteThrottled("config-invalid", "설정 확인 실패 · 자동화 보류: " + ex.Message);
                return;
            }

            if (resetState)
            {
                var enabled = new HashSet<string>(_config.Zones.Where(z => z.Enabled).Select(z => z.Id));
                foreach (string id in _insideZones.Keys.Where(id => !enabled.Contains(id)).ToList())
                {
                    _insideZones.Remove(id);
                    _exitSince.Remove(id);
                }
                _confirmedZones.Clear();
                _pendingConditionCheck = true;
                _nextWifiPollUtc = DateTime.MinValue;
                var retained = new HashSet<string>();
                foreach (var zone in _config.Zones.Where(z => z.Enabled))
                {
                    var old = previous.Zones.FirstOrDefault(z => z.Id == zone.Id && z.Enabled);
                    if (old == null) continue;
                    foreach (var item in zone.GetEnabledAppWatchItems())
                    {
                        if (old.GetEnabledAppWatchItems().Any(w => w.Id == item.Id && w.LaunchTarget == item.LaunchTarget
                            && w.ProcessName == item.ProcessName && w.RequireWindow == item.RequireWindow))
                            retained.Add(zone.Id + ":" + item.Id);
                    }
                }
                foreach (var key in _lastAppWatchChecks.Keys.Where(key => !retained.Contains(key)).ToList())
                    _lastAppWatchChecks.Remove(key);
            }

            DiagnosticsLog.WriteEvent("백그라운드 설정 로드: " + reason + " / zones=" + _config.Zones.Count);
        }

    }
}
