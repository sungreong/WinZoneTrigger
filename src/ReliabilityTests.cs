using System;
using System.IO;

namespace WinZoneTrigger
{
    internal static class ReliabilityTests
    {
        private static void Check(bool value, string label)
        {
            if (!value) throw new Exception(label);
        }

        public static void Run()
        {
            var config = AppConfig.CreateDefault();
            var zone = config.Zones[0];
            var failed = new ScanSnapshot { WifiError = "unavailable", LocationResult = new LocationReadResult { Location = new LocationInfo() } };
            zone.UseCoordinates = true;
            Check(!ScanReliability.IsUnknown(zone, failed), "coordinate-only ignores Wi-Fi error");
            zone.UseCoordinates = false;
            zone.UseWifiCondition = true;
            zone.NearbySsids.Add("test");
            Check(ScanReliability.IsUnknown(zone, failed), "Wi-Fi error is unknown");
            failed.LocationResult = new LocationReadResult { WasRequested = true, Error = "unavailable" };
            failed.WifiError = null;
            Check(!ScanReliability.IsUnknown(zone, failed), "Wi-Fi only ignores location error");
            zone.UseCoordinates = true;
            Check(ScanReliability.IsUnknown(zone, failed), "combined detection preserves uncertainty");
            Check(BackgroundAutomationContext.CanUseScan(config, config), "current scan");
            Check(!BackgroundAutomationContext.CanUseScan(config, AppConfig.CreateDefault()), "stale scan");
            config.AutomationPausedUntilUtc = DateTime.UtcNow.AddMinutes(5);
            Check(!BackgroundAutomationContext.CanUseScan(config, config), "paused scan");
            Check(AppWatchTiming.GetIntervalMilliseconds(3, "Minutes") == 180000, "minutes respected");
            Check(AppWatchTiming.GetIntervalMilliseconds(168, "Hours") == 604800000, "hours respected");
            zone.AppWatchItems = null;
            zone.AppWatchEnabled = true;
            zone.AppWatchLaunchTarget = "fixture.exe";
            zone.AppWatchProcessName = "fixture";
            zone.Normalize();
            Check(zone.AppWatchItems.Count == 1, "legacy watch migrated");
            zone.AppWatchItems.Clear();
            zone.Normalize();
            Check(!zone.HasAppWatchItems(), "deleted watch stays deleted");

            string fixture = Path.GetTempFileName();
            try
            {
                File.WriteAllText(fixture, new string('x', 131072), System.Text.Encoding.ASCII);
                string file = "\"" + fixture + "\"";
                var flood = CommandRunner.Run(Path.Combine(Environment.SystemDirectory, "cmd.exe"),
                    "/d /c type " + file + " & type " + file + " 1>&2", 20000);
                Check(flood.Succeeded && flood.Output.Length == 131072 && flood.Error.Length == 131072,
                    "drain both pipes: " + flood.Summary + " lengths " + flood.Output.Length + "/" + flood.Error.Length);
            }
            finally { File.Delete(fixture); }
            zone.Commands.Add("exit /b 7");
            var result = ZoneExecutor.Execute(zone, delegate { });
            Check(result.PartialFailure && !result.Completed, "failed command is not completion");
            var cancelled = ZoneExecutor.Execute(zone, delegate { }, () => false);
            Check(!cancelled.Completed && !cancelled.PartialFailure, "cancel before execution");
        }
    }
}
