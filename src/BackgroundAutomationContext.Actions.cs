using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace WinZoneTrigger
{
    internal sealed partial class BackgroundAutomationContext
    {
        private void TriggerZone(ZoneRule zone, string reason, bool startupOnly)
        {
            string startMessage = reason + ": " + zone.Name;
            DiagnosticsLog.WriteEvent(startMessage);
            UpdateAutomationEvent(startMessage, "동작 실행 중: " + zone.Name, null);
            EnqueueZoneAction(zone, startupOnly);
        }

        private bool HasEligibleStartupWifiMatch(HashSet<string> visibleSsids, LocationInfo currentLocation)
        {
            foreach (ZoneRule zone in _config.Zones)
            {
                if (!zone.Enabled || !ZoneSchedule.Allows(zone, DateTime.Now) || !zone.RunOnceAtStartup.GetValueOrDefault(true))
                {
                    continue;
                }

                ZoneMatchResult match = AnalyzeZoneMatch(zone, visibleSsids, currentLocation, true);
                if (match.WifiMatch)
                {
                    return true;
                }
            }

            return false;
        }

        private void EnqueueZoneAction(ZoneRule zone, bool startupOnly)
        {
            lock (_actionQueueLock)
            {
                Task previous = _lastZoneActionTask;
                _zoneActionInProgress = true;
                _lastZoneActionTask = (previous ?? Task.FromResult(0)).ContinueWith(delegate(Task finished)
                {
                    try
                    {
                        ZoneExecutionResult result = ZoneExecutor.Execute(zone, DiagnosticsLog.WriteEvent, () => StillAllowed(zone));
                        bool completed = result.Completed;
                        UpdateAutomationEvent(
                            (completed ? "동작 실행 완료: " : "동작 실행 미완료: ") + zone.Name,
                            (completed ? "완료: " : "미완료: ") + zone.Name,
                            null);
                        if (startupOnly)
                        {
                            if (completed || result.PartialFailure)
                            {
                                MarkStartupZoneCompleted(zone);
                                DiagnosticsLog.WriteEvent((completed ? "시작 동작 완료: " : "시작 동작 일부 실패 · 중복 실행 방지로 재시도 생략: ") + zone.Name);
                            }
                            else
                            {
                                DiagnosticsLog.WriteEvent("백그라운드 부팅 초기 동작 미완료, 다음 확인에서 재시도: " + zone.Name);
                            }
                        }
                        if (result.WifiConnectionVerified)
                        {
                            QueueFollowUpScan("Wi-Fi 연결 확인 후 follow-up scan: " + result.ConnectedSsid);
                        }
                    }
                    catch (Exception ex)
                    {
                        DiagnosticsLog.Write("백그라운드 동작 실행 실패: " + (zone == null ? "" : zone.Name), ex);
                        UpdateAutomationEvent("백그라운드 동작 실행 실패: " + (zone == null ? "" : zone.Name), "실패: " + (zone == null ? "" : zone.Name), null);
                    }
                    finally
                    {
                        lock (_actionQueueLock)
                        {
                            if (_lastZoneActionTask.Id == Task.CurrentId) _zoneActionInProgress = false;
                        }
                        if (startupOnly)
                        {
                            PostStartupRetryCompletionCheck();
                        }
                    }
                });
            }
        }

        private void PostStartupRetryCompletionCheck()
        {
            SendOrPostCallback callback = delegate
            {
                if (!_startupRetryActive)
                {
                    return;
                }

                if (AllStartupRunOnceZonesTriggered())
                {
                    StopStartupRetry("시작 시 1회 실행 대상 위치 처리가 완료되어 부팅 초기 확인을 종료합니다.");
                }
                else if (_startupRetryAttemptsRemaining <= 0 && !_scanInProgress && !_zoneActionInProgress)
                {
                    StopStartupRetry("활성 위치를 찾지 못해 부팅 초기 확인을 종료합니다.");
                }
            };

            if (_uiContext != null)
            {
                _uiContext.Post(callback, null);
                return;
            }

            callback(null);
        }

        private void QueueFollowUpScan(string reason)
        {
            DiagnosticsLog.WriteEvent(reason);
            Task.Factory.StartNew(delegate
            {
                for (int attempt = 1; attempt <= 6; attempt++)
                {
                    Thread.Sleep(3000);
                    if (_scanInProgress || _appWatchInProgress || _zoneActionInProgress || _wifiRecoveryInProgress)
                    {
                        DiagnosticsLog.WriteEvent("follow-up scan 대기: 다른 자동 작업 진행 중 (" + attempt + "/6)");
                        continue;
                    }

                    DiagnosticsLog.WriteEvent("follow-up scan 실행: Wi-Fi 연결 이후 조건 재확인");
                    _uiContext.Post(delegate { StartScan(true, false); }, null);
                    return;
                }

                DiagnosticsLog.WriteEvent("follow-up scan 포기: 자동 작업이 계속 진행 중입니다.");
            });
        }

        internal static bool StillAllowed(ZoneRule expected)
        {
            var saved = ConfigStore.ReadStrict();
            var current = saved.Zones.FirstOrDefault(z => z.Id == expected.Id);
            if (saved.IsAutomationPaused() || current == null || !current.Enabled || !ZoneSchedule.Allows(current, DateTime.Now))
                return false;
            var serializer = new JavaScriptSerializer();
            return serializer.Serialize(current) == serializer.Serialize(expected);
        }

        private void RunDueAppWatchChecks(bool force, string reason)
        {
            if (_config != null && _config.IsAutomationPaused())
            {
                return;
            }

            if (_appWatchInProgress)
            {
                DiagnosticsLog.WriteEvent(reason + " 건너뜀: 다른 자동 작업 진행 중");
                return;
            }

            DateTime now = DateTime.UtcNow;
            List<Tuple<ZoneRule, AppWatchItem>> dueTargets = new List<Tuple<ZoneRule, AppWatchItem>>();
            foreach (ZoneRule zone in _config.Zones.Where(z => z.Enabled && IsZoneActive(z) && _confirmedZones.Contains(z.Id) && ZoneSchedule.Allows(z, DateTime.Now)))
            {
                foreach (AppWatchItem item in zone.GetEnabledAppWatchItems())
                {
                    string key = zone.Id + ":" + item.Id;
                    DateTime last;
                    bool due = force
                        || !_lastAppWatchChecks.TryGetValue(key, out last)
                        || now < last || (now - last).TotalMilliseconds >= AppWatchTiming.GetIntervalMilliseconds(item.IntervalValue, item.IntervalUnit);
                    if (due)
                    {
                        _lastAppWatchChecks[key] = now;
                        dueTargets.Add(Tuple.Create(zone, item));
                    }
                }
            }

            if (dueTargets.Count == 0)
            {
                return;
            }

            _appWatchInProgress = true;
            DiagnosticsLog.WriteThrottled("watch-start", reason + " 시작: " + dueTargets.Count + "개 항목");
            UpdateAutomationEvent(reason + " 시작: " + dueTargets.Count + "개 항목", null, "확인 중: " + dueTargets.Count + "개 항목");
            Task.Factory.StartNew(delegate
            {
                foreach (Tuple<ZoneRule, AppWatchItem> target in dueTargets)
                {
                    if (!StillAllowed(target.Item1)) continue;
                    AppWatchItem item = target.Item2;
                    string processName = AppWatchdog.NormalizeProcessName(item.ProcessName);
                    if (string.IsNullOrWhiteSpace(processName) || string.IsNullOrWhiteSpace(item.LaunchTarget))
                    {
                        DiagnosticsLog.WriteEvent(reason + " 건너뜀: 앱 감시 설정 부족 - " + target.Item1.Name);
                        continue;
                    }

                    try
                    {
                        DateTime checkedAtLocal = DateTime.Now;
                        DateTime nextCheckAtLocal = checkedAtLocal.AddMilliseconds(
                            AppWatchTiming.GetIntervalMilliseconds(item.IntervalValue, item.IntervalUnit));
                        bool requireWindow = item.RequireWindow.GetValueOrDefault(false);
                        AppWatchCheckResult result = AppWatchdog.EnsureRunning(
                            processName,
                            item.LaunchTarget,
                            requireWindow,
                            DiagnosticsLog.WriteEvent);
                        string itemText = BuildAppWatchStatusText(result.Summary, checkedAtLocal, nextCheckAtLocal);
                        string appWatchText = target.Item1.Name + ": " + itemText;
                        if (result.LaunchAttempted || !result.MeetsRequirement) DiagnosticsLog.WriteEvent(reason + " 결과(" + target.Item1.Name + "): " + itemText);
                        else DiagnosticsLog.WriteThrottled("watch:" + target.Item1.Id + ":" + item.Id, reason + " 결과(" + target.Item1.Name + "): " + itemText);
                        UpdateAutomationEvent(
                            reason + " 결과(" + target.Item1.Name + "): " + itemText,
                            null,
                            appWatchText,
                            target.Item1.Id,
                            item.Id,
                            itemText);
                    }
                    catch (Exception ex)
                    {
                        DiagnosticsLog.Write("백그라운드 앱 감시 실패: " + target.Item1.Name, ex);
                        string itemText = "실패: " + target.Item1.Name;
                        UpdateAutomationEvent(
                            "백그라운드 앱 감시 실패: " + target.Item1.Name,
                            null,
                            itemText,
                            target.Item1.Id,
                            item.Id,
                            itemText);
                    }
                }
            }).ContinueWith(delegate(Task task)
            {
                try
                {
                    if (task != null && task.IsFaulted)
                    {
                        DiagnosticsLog.Write("백그라운드 앱 감시 작업 실패", task.Exception == null ? null : task.Exception.GetBaseException());
                    }
                }
                finally
                {
                    _appWatchInProgress = false;
                }
            });
        }
    }
}
