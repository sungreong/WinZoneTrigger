import { validateDraft, parseNumber } from './validation.mjs';
import {
  escapeHtml as e,
  time,
  asDate,
  paused,
  lines,
  applyNetwork,
  zoneAvailability,
  wifiPresentation,
} from './model.mjs';
import { wifiView, conditionsView, actionsView, watchView, settingsView, logsView, toggle } from './views.js';
import { demoConfig, demoNetworks, demoStatus } from './demo.mjs';

const $ = (id) => document.getElementById(id);
const demo = new URLSearchParams(location.search).has('demo') && !window.__TAURI__;
let renderedPause = false,
  writing = false,
  statusSequence = 0,
  searchSequence = 0,
  manualHealth;
const pending = new Set();
function setMarkup(id, markup) {
  const el = $(id);
  if (el._markup === markup) return;
  el._markup = markup;
  el.innerHTML = markup;
}
function syncControls() {
  for (const id of ['save', 'reload', 'new-zone', 'settings', 'logs', 'refresh'])
    $(id).disabled = !config || writing;
  for (const b of document.querySelectorAll('[data-quick],[data-action="pause"],[data-action="startup"]')) {
    b.disabled =
      writing || (b.dataset.quick === 'run-now' && (dirty || !zone()?.Enabled || !!paused(config)));
  }
}
async function writeConfig(task) {
  if (writing) return;
  writing = true;
  syncControls();
  try {
    await task();
  } finally {
    writing = false;
    syncControls();
  }
}

let config,
  revision,
  selected,
  tab = 'wifi',
  networks = [],
  status = {},
  dirty = false,
  startup = false,
  busy = 0,
  toastTimer,
  pickerZone,
  editVersion = 0;
const zone = () => config?.Zones.find((z) => z.Id === selected);
const uid = () => crypto.randomUUID().replaceAll('-', '');
async function request(Operation, extra = {}) {
  if (demo) {
    if (Operation === 'load') return { Config: structuredClone(demoConfig), Revision: 'demo', Startup: true };
    if (Operation === 'scan')
      return {
        Networks: demoNetworks,
        Location: { HasLocation: false, Error: '미리보기에서는 좌표를 읽지 않습니다.' },
      };
    if (Operation === 'save') return { Config: structuredClone(extra.Config), Revision: 'demo' };
    if (Operation === 'new-zone')
      return {
        ...structuredClone(demoConfig.Zones[0]),
        Id: uid(),
        Name: '새 위치',
        Enabled: false,
        WifiRecoveryEnabled: false,
        ConnectSsid: '',
        ConnectProfile: '',
        NearbySsids: [],
      };
    if (Operation === 'apps') return [{ Name: '메모장', Target: 'notepad.exe', Source: 'Windows' }];
    if (Operation === 'startup') return extra.Enabled;
    if (Operation === 'pause')
      return {
        Config: {
          ...config,
          AutomationPausedUntilUtc:
            extra.Query === 'resume'
              ? null
              : `/Date(${extra.Query === 'today' ? new Date().setHours(24, 0, 0, 0) : Date.now() + Number(extra.Query) * 60000})/`,
        },
        Revision: 'demo',
      };
    if (Operation === 'run-now') return '미리보기: 저장된 위치·시간 조건을 확인한 뒤 실행합니다.';
    if (Operation === 'network-health')
      return {
        ConnectedSsid: 'Home_5G',
        InternetStatus: 'internet',
        InternetMessage: 'Windows: PC 인터넷 연결 확인됨',
      };
    return '';
  }
  if (!window.__TAURI__)
    throw new Error('앱에서 열어주세요. 화면 미리보기는 주소에 ?demo를 붙여 실행할 수 있습니다.');
  return window.__TAURI__.core.invoke('engine_request', { request: { Operation, ...extra } });
}
function toast(message, error = false) {
  clearTimeout(toastTimer);
  $('toast').textContent = message;
  $('toast').className = error ? 'error' : '';
  $('toast').hidden = false;
  toastTimer = setTimeout(() => ($('toast').hidden = true), error ? 12000 : 4500);
}
async function run(task, button) {
  if (button && pending.has(button)) return;
  busy++;
  if (button) {
    pending.add(button);
    button.setAttribute('aria-busy', 'true');
    button.disabled = true;
  }
  try {
    return await task();
  } catch (err) {
    toast(String(err?.message || err), true);
  } finally {
    busy--;
    if (button) {
      pending.delete(button);
      button.removeAttribute('aria-busy');
      button.disabled = false;
    }
    syncControls();
  }
}
function setDirty(value = true) {
  dirty = value;
  if (value) editVersion++;
  $('dirty-dot').className = `dot ${dirty ? 'warning' : 'neutral'}`;
  $('save-status').textContent = dirty
    ? '저장하지 않은 변경사항이 있어요'
    : demo
      ? '미리보기 · 실제 설정에 저장되지 않습니다'
      : '모든 변경사항이 저장되었습니다';
  syncControls();
  const hint = $('run-hint');
  if (hint)
    hint.textContent = dirty
      ? '변경사항을 저장한 뒤 실행하세요.'
      : '저장된 위치와 시간 조건이 맞으면 실행합니다.';
}
async function confirm(title, message) {
  $('confirm-title').textContent = title;
  $('confirm-message').textContent = message;
  const d = $('confirm');
  d.returnValue = 'cancel';
  d.showModal();
  return new Promise((resolve) =>
    d.addEventListener('close', () => resolve(d.returnValue === 'ok'), { once: true }),
  );
}

function renderNav(decisions) {
  setMarkup(
    'zones',
    config.Zones.map((z, i) => {
      const state = zoneAvailability(z, config, status, Date.now(), decisions.get(z.Id) ?? null);
      return `<button class="zone-button state-${state.key} ${z.Id === selected && !['logs', 'settings'].includes(tab) ? 'selected' : ''}" data-zone="${e(z.Id)}" aria-current="${z.Id === selected && !['logs', 'settings'].includes(tab) ? 'page' : 'false'}" title="${e(z.Name)} · ${e(state.detail)}"><span class="zone-icon">${i === 0 ? '⌂' : '◇'}</span><span class="zone-copy"><strong>${e(z.Name)}</strong><small class="${state.tone}">${e(state.label)}</small></span><span class="dot ${state.tone}"></span></button>`;
    }).join(''),
  );
}

function render() {
  if (!config) return;
  const z = zone();
  const global = tab === 'settings' || tab === 'logs';
  $('settings').setAttribute('aria-current', tab === 'settings' ? 'page' : 'false');
  $('logs').setAttribute('aria-current', tab === 'logs' ? 'page' : 'false');
  setHeading();
  $('subtitle').hidden = global || !!z;
  $('subtitle').textContent = '위치를 추가하고 주변 Wi-Fi나 좌표를 지정하세요.';
  $('zone-actions').innerHTML = !global && z ? toggle('Enabled', z.Enabled, '자동화 사용') : '';
  $('tabs').hidden = global || !z;
  $('tabs').innerHTML = [
    ['wifi', 'Wi-Fi 복구'],
    ['conditions', '위치 감지'],
    ['actions', '실행 동작'],
    ['watch', '앱 감시'],
  ]
    .map(
      ([id, label]) =>
        `<button class="tab ${tab === id ? 'selected' : ''}" data-tab="${id}" aria-current="${tab === id ? 'page' : 'false'}">${label}${id === 'watch' && z?.AppWatchItems?.length ? ` · ${z.AppWatchItems.length}` : ''}</button>`,
    )
    .join('');
  $('connection').hidden = tab !== 'wifi' || !z;
  renderedPause = !!paused(config);
  $('quick-controls').innerHTML =
    `${!global && z ? '<button class="button primary" data-quick="run-now">▶ 지금 실행</button>' : ''}${paused(config) ? '<button class="button" data-quick="resume">자동화 재개</button>' : '<button class="button" data-quick="30">30분 쉬기</button><button class="button" data-quick="60">1시간 쉬기</button><button class="button" data-quick="today">오늘 자동화 끄기</button>'}<span class="quick-hint">${paused(config) ? '재개 예정: ' + e(asDate(config.AutomationPausedUntilUtc)?.toLocaleString('ko-KR')) : global || !z ? '일시 정지는 모든 위치에 적용됩니다.' : `<span id="run-hint">${dirty ? '변경사항을 저장한 뒤 실행하세요.' : '저장된 위치와 시간 조건이 맞으면 실행합니다.'}</span>`}</span>`;

  $('content')._markup = null;
  $('content').innerHTML =
    tab === 'settings'
      ? settingsView(config, startup)
      : tab === 'logs'
        ? logsView(status)
        : !z
          ? '<div class="empty">장소마다 다른 Wi-Fi와 실행할 앱을 설정할 수 있어요.<br><button class="button primary" data-action="new-zone">＋ 첫 위치 만들기</button></div>'
          : tab === 'wifi'
            ? wifiView(z, networks)
            : tab === 'conditions'
              ? conditionsView(z, networks)
              : tab === 'actions'
                ? actionsView(z)
                : watchView(z);
  updateStatus();
}
function setHeading() {
  const title = tab === 'settings' ? '앱 설정' : tab === 'logs' ? '활동 기록' : zone()?.Name || '새 위치';
  for (const id of ['title', 'breadcrumb']) {
    $(id).textContent = title;
    $(id).title = title;
  }
}
function updateStatus() {
  const a = status.Automation || {},
    saved = status.Wifi || {},
    date = asDate(a.UpdatedAtLocal);
  const w =
    manualHealth && manualHealth.CheckedAt > (asDate(saved.CheckedAt)?.getTime() || 0)
      ? { ...saved, ...manualHealth }
      : saved;
  const stale = !date || Math.abs(Date.now() - date.getTime()) > 180000;
  const decisions = new Map((status.Decisions || []).map((d) => [d.ZoneId, d]));
  const decision = decisions.get(selected);
  renderNav(decisions);
  const state = zoneAvailability(zone(), config, status, Date.now(), decision ?? null);
  const runButton = document.querySelector('[data-quick="run-now"]');
  if (runButton) runButton.textContent = state.key === 'ready' ? '▶ 지금 실행' : '↻ 조건 확인 후 실행';
  syncControls();
  $('availability').hidden = !zone() || tab === 'settings' || tab === 'logs';
  $('availability').className = `availability ${state.tone}`;
  const observation = decision ? `${time(decision.CheckedAt)} · ${decision.Message}` : state.detail;
  setMarkup(
    'availability',
    `<span class="dot ${state.tone}"></span><div><strong>${e(state.label)}</strong><span class="observation">${e(dirty ? '편집 중 · 아래 판정은 저장된 설정 기준입니다. ' : '')}${e(observation)}</span></div>`,
  );
  const audio = $('audio-feedback');
  if (audio) audio.textContent = status.Audio?.Message || '';
  const health = $('wifi-health');
  if (health)
    health.innerHTML = `<span class="health-state ${w.InternetStatus === 'no-internet' ? 'warning' : ''}">${e(w.InternetMessage || '상태 확인 버튼으로 Windows 연결 진단을 가져오세요.')}</span><span>${w.DisconnectedSince ? 'Wi-Fi 끊김 감지: ' + time(w.DisconnectedSince) : '마지막 복구: ' + time(w.LastRecoveredAt)}</span>`;
  $('engine-status').textContent = demo
    ? '화면 미리보기'
    : paused(config)
      ? '자동화 정지 중'
      : stale
        ? '상태 확인 필요'
        : '백그라운드 정상';
  $('engine-status').className = `status-pill ${!demo && (stale || paused(config)) ? 'warning' : ''}`;
  const wifiZone = config?.Zones.find((z) => z.Id === w.ZoneId);
  const wifiMessage =
    wifiZone && wifiZone.Id !== selected ? `${wifiZone.Name}의 최근 복구: ${w.Message || ''}` : w.Message;
  const wifiDisplay = wifiPresentation(w, networks);
  const connected = wifiDisplay.title;
  $('connection').className = `connection ${wifiDisplay.tone}`;
  setMarkup(
    'connection',
    `<div class="signal-icon" aria-hidden="true"><i></i><i></i><i></i></div><div><div class="small-label">PC의 Wi-Fi 연결</div><strong>${e(connected || '아직 연결을 확인하지 않았어요')}</strong><p>${e(wifiMessage || '주변 Wi-Fi를 찾아 원하는 연결을 선택해보세요.')}</p></div><div class="connection-meta"><div>최근 확인 <b>${time(w.CheckedAt)}</b></div><div>다음 확인 <b>${w.NextCheckAt ? time(w.NextCheckAt) : '설정한 주기마다'}</b></div></div>`,
  );
}
async function refreshStatus() {
  const seq = ++statusSequence;
  const next = demo
    ? demoStatus()
    : await window.__TAURI__.core.invoke('read_status', { includeLogs: tab === 'logs' });
  if (seq !== statusSequence) return;
  status = next || {};
  if (!Array.isArray(status.Decisions)) status.Decisions = [];
  status.Decisions = status.Decisions.filter((d) => d?.ZoneId);
  if (renderedPause !== !!paused(config)) {
    render();
    return;
  }
  updateStatus();
  if (tab === 'logs') {
    const scroll = $('log-output')?.scrollTop;
    setMarkup('content', logsView(status));
    if (scroll) $('log-output').scrollTop = scroll;
  }
}
async function load() {
  const version = editVersion;
  const result = await request('load');
  if (version !== editVersion) throw Error('편집 중인 내용이 있어 다시 불러오기를 취소했습니다.');
  config = result.Config;
  revision = result.Revision;
  startup = result.Startup;
  selected = config.Zones.some((z) => z.Id === selected) ? selected : config.Zones[0]?.Id;
  setDirty(false);
  render();
  await refreshStatus();
}
function showIssue(issue) {
  if (issue.zone) selected = issue.zone;
  tab = issue.tab;
  render();
  const prefix =
    issue.watch != null
      ? `[data-watch="${issue.watch}"] `
      : issue.period != null
        ? `[data-period="${issue.period}"] `
        : '';
  const input = document.querySelector(
    issue.field === 'ScheduleDays' ? '[data-day]' : prefix + `[data-field="${issue.field}"]`,
  );
  if (!input) {
    toast(issue.message, true);
    return;
  }
  const message = document.createElement('p');
  message.className = 'field-error';
  message.id = 'field-error';
  message.textContent = issue.message;
  const group = input.closest('.field,.day-picker,.switch');
  group.after(message);
  input.setAttribute('aria-invalid', 'true');
  input.setAttribute('aria-describedby', message.id);
  group.scrollIntoView({ block: 'center' });
  input.focus({ preventScroll: true });
}
async function save() {
  const issue = validateDraft(config);
  if (issue) {
    showIssue(issue);
    return;
  }
  const savingVersion = editVersion;
  const result = await request('save', { Config: structuredClone(config), Revision: revision });
  revision = result.Revision;
  if (editVersion === savingVersion) {
    config = result.Config;
    setDirty(false);
    render();
  }
  if (result.EngineError) return toast('저장했지만 엔진을 시작하지 못했습니다. ' + result.EngineError, true);
  toast(
    demo
      ? '미리보기 설정을 적용했습니다.'
      : editVersion === savingVersion
        ? '저장했습니다. 백그라운드에 곧 반영됩니다.'
        : '저장했습니다. 저장 중에 추가한 변경사항은 한 번 더 저장해주세요.',
  );
}
function edit(event) {
  const input = event.target,
    key = input.dataset.field;
  if (input.hasAttribute('aria-invalid') || input.dataset.day !== undefined) {
    const invalid = document.querySelector('[aria-invalid=true]');
    invalid?.removeAttribute('aria-invalid');
    invalid?.removeAttribute('aria-describedby');
    $('field-error')?.remove();
  }
  if (input.dataset.day !== undefined) {
    const z = zone(),
      bit = 1 << Number(input.dataset.day);
    z.ScheduleDays = input.checked ? (z.ScheduleDays ?? 127) | bit : (z.ScheduleDays ?? 127) & ~bit;
    setDirty();
    return;
  }
  if (!key) return;
  const scope = input.dataset.scope;
  let target =
    scope === 'config'
      ? config
      : scope === 'period'
        ? config.BrightnessPeriods[Number(input.closest('[data-period]').dataset.period)]
        : scope === 'watch'
          ? zone()?.AppWatchItems[Number(input.closest('[data-watch]').dataset.watch)]
          : zone();
  if (!target) return;
  target[key] = input.dataset.minute
    ? parseNumber(input.value, true)
    : input.type === 'checkbox'
      ? input.checked
      : input.dataset.list
        ? lines(input.value)
        : input.type === 'number'
          ? parseNumber(input.value, false)
          : input.value;
  const wasDirty = dirty;
  setDirty();
  if (key === 'Name') setHeading();
  if (key === 'IntervalUnit')
    input.closest('[data-watch]').querySelector('[data-field="IntervalValue"]').max =
      input.value === 'Hours' ? 168 : 10080;
  if (!wasDirty || key === 'Name' || key === 'Enabled') updateStatus();
}
$('content').addEventListener('input', edit);
$('zone-actions').addEventListener('change', edit);
$('zones').addEventListener('click', (event) => {
  const b = event.target.closest('[data-zone]');
  if (b) {
    selected = b.dataset.zone;
    tab = 'wifi';
    render();
    $('workspace').scrollTop = 0;
  }
});
$('tabs').addEventListener('click', (event) => {
  const b = event.target.closest('[data-tab]');
  if (b) {
    const wasSticky = $('tabs').getBoundingClientRect().top <= $('workspace').getBoundingClientRect().top + 1;
    tab = b.dataset.tab;
    render();
    if (wasSticky) $('tabs').scrollIntoView({ block: 'start' });
    $('tabs').querySelector('.selected')?.focus({ preventScroll: true });
  }
});
$('settings').onclick = () => {
  tab = 'settings';
  render();
  $('workspace').scrollTop = 0;
};
$('logs').onclick = () => {
  tab = 'logs';
  render();
  $('workspace').scrollTop = 0;
  run(refreshStatus);
};
$('save').onclick = () => run(() => writeConfig(save), $('save'));
$('reload').onclick = () =>
  run(async () => {
    if (
      !dirty ||
      (await confirm(
        '변경사항을 취소할까요?',
        '저장하지 않은 변경사항을 버리고 마지막 저장 상태로 돌아갑니다.',
      ))
    )
      await writeConfig(load);
  }, $('reload'));
$('refresh').onclick = () =>
  run(async () => {
    await refreshStatus();
    toast('최신 상태를 확인했습니다. 설정 편집 내용은 유지됩니다.');
  }, $('refresh'));
async function newZone() {
  const original = config;
  const z = await request('new-zone');
  if (original !== config) return;
  z.Enabled = false;
  config.Zones.push(z);
  selected = z.Id;
  tab = 'conditions';
  setDirty();
  render();
}
$('new-zone').onclick = () => run(newZone, $('new-zone'));

$('content').addEventListener('click', (event) =>
  run(async () => {
    const button = event.target.closest('button');
    if (!button) return;
    const z = zone();
    if (button.dataset.network !== undefined) {
      const n = networks[Number(button.dataset.network)];
      if (button.dataset.purpose === 'target') applyNetwork(z, n);
      else {
        z.NearbySsids ||= [];
        z.NearbySsids = z.NearbySsids.includes(n.Ssid)
          ? z.NearbySsids.filter((s) => s !== n.Ssid)
          : [...z.NearbySsids, n.Ssid];
        z.UseWifiCondition = true;
      }
      setDirty();
      render();
      return;
    }
    if (button.dataset.removeSsid) {
      z.NearbySsids = z.NearbySsids.filter((s) => s !== button.dataset.removeSsid);
      setDirty();
      render();
      return;
    }
    if (button.dataset.deletePeriod !== undefined) {
      config.BrightnessPeriods.splice(Number(button.dataset.deletePeriod), 1);
      setDirty();
      render();
      return;
    }
    if (button.dataset.deleteWatch !== undefined) {
      z.AppWatchItems.splice(Number(button.dataset.deleteWatch), 1);
      setDirty();
      render();
      return;
    }
    switch (button.dataset.action) {
      case 'new-zone':
        await newZone();
        break;
      case 'new-period':
        config.BrightnessPeriods ||= [];
        config.BrightnessPeriods.push({
          Id: uid(),
          Enabled: true,
          StartMinuteOfDay: 540,
          BrightnessPercent: 70,
          NightLightAction: 'Keep',
        });
        setDirty();
        render();
        break;
      case 'diagnose': {
        button.disabled = true;
        try {
          const health = await request('network-health');
          manualHealth = {
            ...health,
            CheckedAt: Date.now(),
            Message: 'Windows 연결 상태를 직접 확인했습니다.',
            ZoneId: null,
            Status: 'checked',
            NextCheckAt: status.Wifi?.NextCheckAt,
            LastRecoveredAt: status.Wifi?.LastRecoveredAt,
            DisconnectedSince: health.ConnectedSsid ? null : status.Wifi?.DisconnectedSince,
          };
          updateStatus();
        } finally {
          button.disabled = false;
        }
        break;
      }
      case 'scan':
      case 'coordinates': {
        const coordinates = button.dataset.action === 'coordinates',
          version = editVersion;
        button.disabled = true;
        button.textContent = '찾는 중…';
        try {
          const result = await request('scan', { Location: coordinates });
          if (!coordinates) networks = result.Networks || [];
          if (coordinates) {
            if (z !== zone() || version !== editVersion)
              throw Error('편집 내용이 바뀌어 현재 좌표를 적용하지 않았습니다. 다시 시도하세요.');
            if (!result.Location?.HasLocation)
              throw new Error(result.Location?.Error || 'Windows 위치 서비스를 확인하세요.');
            const { Latitude, Longitude } = result.Location.Location;
            Object.assign(z, { Latitude, Longitude });
            z.UseCoordinates = true;
            setDirty();
          }
          render();
          toast(
            coordinates
              ? '현재 좌표를 가져왔습니다. 저장하면 적용됩니다.'
              : `${networks.length}개의 Wi-Fi를 찾았습니다.`,
          );
        } finally {
          button.disabled = false;
          if (button.isConnected) render();
        }
        break;
      }
      case 'duplicate': {
        const copy = structuredClone(z);
        copy.Id = uid();
        copy.Name += ' 복사';
        copy.Enabled = false;
        (copy.AppWatchItems || []).forEach((w) => (w.Id = uid()));
        config.Zones.push(copy);
        selected = copy.Id;
        setDirty();
        render();
        break;
      }
      case 'delete':
        if (
          await confirm(
            '이 위치를 삭제할까요?',
            `${z.Name}의 감지 조건과 실행 설정을 삭제합니다. 저장하면 적용됩니다.`,
          )
        ) {
          config.Zones = config.Zones.filter((x) => x.Id !== z.Id);
          selected = config.Zones[0]?.Id;
          setDirty();
          render();
        }
        break;
      case 'new-watch':
        z.AppWatchItems ||= [];
        z.AppWatchItems.push({
          Id: uid(),
          Enabled: true,
          RequireWindow: false,
          LaunchTarget: '',
          ProcessName: '',
          IntervalValue: 5,
          IntervalUnit: 'Minutes',
        });
        setDirty();
        render();
        break;
      case 'file': {
        const path = await request('pick-file');
        if (path && config.Zones.includes(z)) {
          z.AppLaunches ||= [];
          z.AppLaunches.push(path);
          setDirty();
          render();
        }
        break;
      }
      case 'apps':
        pickerZone = z.Id;
        $('app-picker').showModal();
        $('app-results').textContent = '앱을 찾는 중입니다…';
        await findApps();
        break;
      case 'pause':
        await writeConfig(() => quickPause(paused(config) ? 'resume' : '60'));
        break;
      case 'startup':
        await writeConfig(async () => {
          startup = await request('startup', { Enabled: !startup });
          render();
          toast(startup ? 'Windows 자동 시작을 등록했습니다.' : 'Windows 자동 시작을 해제했습니다.');
        });
        break;
      case 'folder':
        if (!demo) await window.__TAURI__.core.invoke('open_config_folder');
        break;
    }
  }),
);
async function quickPause(mode) {
  const result = await request('pause', { Query: mode, Revision: revision });
  config.AutomationPausedUntilUtc = result.Config.AutomationPausedUntilUtc;
  revision = result.Revision;
  render();
  if (result.EngineError)
    return toast('설정은 저장했지만 엔진을 시작하지 못했습니다. ' + result.EngineError, true);
  toast(
    mode === 'resume' ? '자동화를 재개했습니다.' : '자동화를 잠시 멈췄습니다. 편집 중인 설정은 유지됩니다.',
  );
}
$('quick-controls').addEventListener('click', (event) => {
  const b = event.target.closest('[data-quick]');
  if (!b) return;
  run(async () => {
    if (b.dataset.quick === 'run-now') {
      toast(await request('run-now', { ZoneId: selected, Revision: revision }));
    } else await writeConfig(() => quickPause(b.dataset.quick));
  }, b);
});
let searchTimer;
async function findApps() {
  const seq = ++searchSequence;
  let items;
  try {
    items = await request('apps', { Query: $('app-query').value });
  } catch (err) {
    if (seq === searchSequence)
      $('app-results').textContent = '앱을 찾지 못했습니다. ' + String(err.message || err);
    return;
  }
  if (seq !== searchSequence || !$('app-picker').open) return;
  $('app-results').replaceChildren();
  for (const item of items) {
    const b = document.createElement('button');
    b.className = 'button';
    b.textContent = item.Name + ' · ' + item.Source;
    b.title = item.Target;
    b.onclick = () => {
      const target = config.Zones.find((z) => z.Id === pickerZone);
      if (!target) return;
      target.AppLaunches ||= [];
      target.AppLaunches.push(item.Target);
      setDirty();
      $('app-picker').close();
      render();
    };
    $('app-results').append(b);
  }
  if (!items.length) $('app-results').textContent = '검색 결과가 없습니다. 실행 파일을 직접 선택해보세요.';
}
$('app-picker').onclose = () => {
  searchSequence++;
  clearTimeout(searchTimer);
};
$('app-query').oninput = () => {
  searchSequence++;
  $('app-results').textContent = '앱을 찾는 중입니다…';
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => run(findApps), 350);
};
$('close-picker').onclick = () => $('app-picker').close();
window.addEventListener('keydown', (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key === 's') {
    event.preventDefault();
    if (config && !busy && !document.querySelector('dialog[open]')) run(() => writeConfig(save), $('save'));
  }
});
await run(async () => {
  await load();
  if (demo) {
    networks = demoNetworks;
    render();
  }
});
if (!config) {
  $('content').innerHTML =
    '<div class="error-page">설정을 불러오지 못했습니다. 오류 메시지를 확인한 후 다시 시도하세요.<br><button id="retry-load" class="button">다시 불러오기</button></div>';
  $('retry-load').onclick = () => run(load);
}
setInterval(() => {
  if (config && !busy && !document.hidden && window.__TAURI__) run(refreshStatus);
}, 10000);
document.addEventListener('visibilitychange', () => {
  if (config && !document.hidden && !busy && window.__TAURI__) run(refreshStatus);
});
