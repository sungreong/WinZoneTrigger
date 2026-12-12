// A tab switch removes its inputs. Check the full draft, then locate the
// corresponding control in the requested zone, watch or brightness period.
export function validateDraft(config) {
  const within = (v, low, high) => Number.isInteger(v) && v >= low && v <= high;
  const required = (value) => typeof value === 'string' && value.trim().length > 0;
  const settings = (field, message, period) => ({ tab: 'settings', field, message, period });
  if (!within(config.ManualOverrideMinutes, 1, 1440))
    return settings('ManualOverrideMinutes', '수동 변경 유지 시간은 1~1440분입니다.');
  if (!within(config.DefaultBrightnessPercent, 1, 100))
    return settings('DefaultBrightnessPercent', '기본 밝기는 1~100%입니다.');

  const starts = new Set();
  for (const [i, p] of (config.BrightnessPeriods || []).entries()) {
    if (!within(p.StartMinuteOfDay, 0, 1439))
      return settings('StartMinuteOfDay', '밝기 일정의 시작 시간을 입력하세요.', i);
    if (!within(p.BrightnessPercent, 1, 100)) return settings('BrightnessPercent', '밝기는 1~100%입니다.', i);
    if (p.Enabled && starts.has(p.StartMinuteOfDay))
      return settings('StartMinuteOfDay', '같은 시각에 시작하는 밝기 일정이 있습니다.', i);
    if (p.Enabled) starts.add(p.StartMinuteOfDay);
  }

  for (const z of config.Zones) {
    const issue = (tab, field, message, watch) => ({ zone: z.Id, tab, field, message, watch });
    const condition = (field, msg) => issue('conditions', field, msg);
    const wifi = (field, msg) => issue('wifi', field, msg);
    if (!required(z.Name)) return condition('Name', '위치 이름을 입력하세요.');
    if (!within(z.ScanIntervalSeconds, 5, 3600))
      return condition('ScanIntervalSeconds', '위치 확인 주기는 5~3600초입니다.');
    if (z.ScheduleEnabled && !within(z.ScheduleDays, 1, 127))
      return condition('ScheduleDays', '실행할 요일을 하나 이상 선택하세요.');
    for (const key of ['ScheduleStartMinute', 'ScheduleEndMinute'])
      if (!within(z[key], 0, 1439)) return condition(key, '실행 시간을 입력하세요.');
    if (!Number.isFinite(z.Latitude) || Math.abs(z.Latitude) > 90)
      return condition('Latitude', '위도는 -90부터 90까지 입력하세요.');
    if (!Number.isFinite(z.Longitude) || Math.abs(z.Longitude) > 180)
      return condition('Longitude', '경도는 -180부터 180까지 입력하세요.');
    if (!within(z.RadiusMeters, 1, 100000)) return condition('RadiusMeters', '반경은 1~100000m입니다.');
    if (!within(z.WifiRecoveryIntervalSeconds, 30, 3600))
      return wifi('WifiRecoveryIntervalSeconds', 'Wi-Fi 확인 주기는 30~3600초입니다.');
    if (!within(z.WifiPriority, 0, 100)) return wifi('WifiPriority', '우선순위는 0~100입니다.');
    if (z.WifiRecoveryEnabled && !required(z.ConnectSsid))
      return wifi('ConnectSsid', '복구할 Wi-Fi를 선택하세요.');
    if ((z.WifiRecoveryEnabled || z.ConnectWifiEnabled) && !required(z.ConnectProfile))
      return wifi('ConnectProfile', '연결할 Windows 프로필을 선택하세요.');
    if (z.WifiRecoveryEnabled && !z.UseCoordinates && !(z.UseWifiCondition && z.NearbySsids?.some(required)))
      return condition('UseWifiCondition', '자동 복구에 사용할 주변 Wi-Fi나 좌표를 설정하세요.');
    if (!within(z.VolumePercent, 0, 100)) return issue('actions', 'VolumePercent', '볼륨은 0~100%입니다.');
    for (const [i, w] of (z.AppWatchItems || []).entries()) {
      if (w.Enabled && !required(w.LaunchTarget))
        return issue('watch', 'LaunchTarget', '실행할 앱을 입력하세요.', i);
      if (w.Enabled && !required(w.ProcessName))
        return issue('watch', 'ProcessName', '감시할 프로세스 이름을 입력하세요.', i);
      const max = w.IntervalUnit === 'Hours' ? 168 : 10080;
      if (!within(w.IntervalValue, 1, max))
        return issue('watch', 'IntervalValue', '감시 주기는 1~168시간 또는 1~10080분입니다.', i);
    }
  }
  return null;
}

export function parseNumber(input, minute) {
  if (!input) return null;
  if (!minute) return Number(input);
  const [hours, minutes] = input.split(':').map(Number);
  return hours * 60 + minutes;
}
