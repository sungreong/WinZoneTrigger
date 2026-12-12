using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Linq;
using Microsoft.Win32;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace WinZoneTrigger
{
    internal static class ConfigStore
    {
        public static readonly string ConfigDirectory =
            Environment.GetEnvironmentVariable("WINZONE_TEST_DATA") ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "WinZoneTrigger");

        public static readonly string ConfigPath = Path.Combine(ConfigDirectory, "config.json");

        public static AppConfig ReadStrict()
        {
            AppConfig config = new JavaScriptSerializer().Deserialize<AppConfig>(AtomicFile.Read(ConfigPath));
            if (config == null || config.Zones == null || config.Zones.Any(z => z == null))
                throw new InvalidDataException("위치 설정을 읽을 수 없습니다. config.json과 백업 파일을 확인하세요.");
            config.Normalize();
            return config;
        }

        public static AppConfig Load()
        {
            try
            {
                if (File.Exists(ConfigPath)) return ReadStrict();
                return WithLock(delegate
                {
                    if (File.Exists(ConfigPath)) return ReadStrict();
                    AppConfig created = AppConfig.CreateDefault();
                    SaveCore(created);
                    return created;
                });
            }
            catch (Exception ex)
            {
                DiagnosticsLog.WriteThrottled("config-read", "설정 읽기 실패: " + ex.Message);
                return Inactive();
            }
        }

        public static AppConfig Inactive()
        {
            AppConfig fallback = AppConfig.CreateDefault();
            fallback.Zones.Clear();
            return fallback;
        }

        public static void Save(AppConfig config)
        {
            WithLock(delegate { SaveCore(config); return true; });
        }

        public static T WithLock<T>(Func<T> action)
        {
            using (Mutex gate = new Mutex(false, @"Local\WinZoneTrigger.ConfigWrite"))
            {
                bool acquired = false;
                try
                {
                    try { acquired = gate.WaitOne(10000); } catch (AbandonedMutexException) { acquired = true; }
                    if (!acquired) throw new IOException("다른 화면에서 설정을 저장 중입니다.");
                    return action();
                }
                finally { if (acquired) gate.ReleaseMutex(); }
            }
        }

        private static void SaveCore(AppConfig config)
        {
            if (!Directory.Exists(ConfigDirectory))
            {
                Directory.CreateDirectory(ConfigDirectory);
            }

            config.Normalize();
            string json = new JavaScriptSerializer().Serialize(config);
            AtomicFile.Write(ConfigPath, json);
        }
    }

    internal static class AppIconProvider
    {
        public static Icon CreateApplicationIcon()
        {
            try
            {
                Icon extracted = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
                if (extracted != null)
                {
                    try
                    {
                        return (Icon)extracted.Clone();
                    }
                    finally
                    {
                        extracted.Dispose();
                    }
                }
            }
            catch (Exception ex)
            {
                DiagnosticsLog.Write("앱 아이콘 로드 실패", ex);
            }

            try
            {
                Icon fallback = SystemIcons.Application;
                return fallback == null ? null : (Icon)fallback.Clone();
            }
            catch
            {
                return null;
            }
        }
    }

}
