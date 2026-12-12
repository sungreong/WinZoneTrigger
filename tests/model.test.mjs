import test from 'node:test';
import assert from 'node:assert/strict';
import {
  escapeHtml,
  lines,
  asDate,
  applyNetwork,
  paused,
  zoneAvailability,
  wifiPresentation,
} from '../desktop/model.mjs';
test('untrusted SSID and log text is escaped', () =>
  assert.equal(escapeHtml('<img onerror="x">&'), '&lt;img onerror=&quot;x&quot;&gt;&amp;'));
test('legacy .NET date format remains readable', () =>
  assert.equal(asDate('/Date(1700000000000)/').getTime(), 1700000000000));
test('empty dates remain unknown', () => assert.equal(asDate(null), null));
test('radio off recovery has a warning title', () =>
  assert.deepEqual(wifiPresentation({ Status: 'radio-starting' }), {
    title: 'Wi-Fi 전원을 켜는 중',
    tone: 'warning',
  }));
test('radio errors never display cached connected SSID', () =>
  assert.equal(
    wifiPresentation({ Status: 'radio-error' }, [{ Ssid: 'Old', Connected: true }]).tone,
    'warning',
  ));
test('fresh disconnected result overrides old picker', () =>
  assert.equal(
    wifiPresentation({ CheckedAt: '/Date(1700000000000)/', ConnectedSsid: '' }, [
      { Ssid: 'Old', Connected: true },
    ]).title,
    '연결된 Wi-Fi 없음',
  ));
test('confirmed connected Wi-Fi remains green', () =>
  assert.deepEqual(wifiPresentation({ ConnectedSsid: 'Home' }), { title: 'Home', tone: '' }));
test('Windows multiline actions are preserved', () => assert.deepEqual(lines('a\r\nb\n\n'), ['a', 'b']));
test('selecting a target preserves detection conditions', () => {
  const z = { NearbySsids: ['beacon'] };
  applyNetwork(z, { Ssid: 'Home', ProfileName: 'Saved Home' });
  assert.equal(z.ConnectProfile, 'Saved Home');
  assert.deepEqual(z.NearbySsids, ['beacon']);
});
test('unsaved networks cannot be selected', () =>
  assert.throws(() => applyNetwork({}, { Ssid: 'Guest', ProfileName: '' })));
test('legacy pause uses its actual timestamp', () => {
  assert.ok(paused({ AutomationPausedUntilUtc: `/Date(${Date.now() + 60000})/` }));
  assert.ok(!paused({ AutomationPausedUntilUtc: '/Date(1)/' }));
});

const now = Date.now(),
  z = { Id: 'home', Enabled: true, ScanIntervalSeconds: 30 };
const live = {
  Automation: { UpdatedAtLocal: new Date(now).toISOString() },
  Decisions: [
    {
      ZoneId: 'home',
      Enabled: true,
      LocationMatches: true,
      TimeAllowed: true,
      CheckedAt: new Date(now).toISOString(),
    },
  ],
};
test('enabled alone never means currently usable', () =>
  assert.equal(zoneAvailability(z, {}, {}).key, 'unknown'));
test('matching location is ready', () => assert.equal(zoneAvailability(z, {}, live, now).key, 'ready'));
test('enabled but outside location waits', () => {
  const s = structuredClone(live);
  s.Decisions[0].LocationMatches = false;
  assert.equal(zoneAvailability(z, {}, s, now).key, 'outside');
});
test('unknown detection never reuses sticky active state', () => {
  const s = structuredClone(live);
  s.Decisions[0].LocationMatches = null;
  s.Automation.ActiveZoneIds = ['home'];
  assert.equal(zoneAvailability(z, {}, s, now).key, 'unknown');
});
test('matching location outside hours waits', () => {
  const s = structuredClone(live);
  s.Decisions[0].TimeAllowed = false;
  assert.equal(zoneAvailability(z, {}, s, now).key, 'schedule');
});
test('disabled has a separate status', () =>
  assert.equal(zoneAvailability({ ...z, Enabled: false }, {}, live, now).key, 'disabled'));
test('paused stays distinct from outside', () =>
  assert.equal(
    zoneAvailability(z, { AutomationPausedUntilUtc: new Date(now + 60000).toISOString() }, live, now).key,
    'paused',
  ));
test('stale observation cannot show ready', () =>
  assert.equal(zoneAvailability(z, {}, live, now + 240000).key, 'unknown'));

import { validateDraft, parseNumber } from '../desktop/validation.mjs';
import { demoConfig } from '../desktop/demo.mjs';
import { watchView, conditionsView } from '../desktop/views.js';

test('complete draft accepts zero but preserves an empty numeric or time field', () => {
  assert.equal(validateDraft(demoConfig), null);
  assert.equal(parseNumber(''), null);
  assert.equal(parseNumber('', true), null);
  assert.equal(parseNumber('00:00', true), 0);
  assert.equal(parseNumber('23:59', true), 1439);
  assert.equal(parseNumber('0'), 0);
  const draft = structuredClone(demoConfig);
  draft.Zones[1].ScheduleStartMinute = null;
  const issue = validateDraft(draft);
  assert.equal(issue.zone, 'demo-office');
  assert.equal(issue.field, 'ScheduleStartMinute');
  assert.match(conditionsView(draft.Zones[1], []), /ScheduleStartMinute" type="time"[^>]*value=""/);
});

test('invalid hidden tab directs the user to the exact watch and respects units', () => {
  const draft = structuredClone(demoConfig);
  draft.Zones[1].AppWatchItems = [
    {
      Enabled: true,
      LaunchTarget: 'fixture.exe',
      ProcessName: '',
      IntervalUnit: 'Hours',
      IntervalValue: 169,
    },
  ];
  assert.equal(validateDraft(draft).field, 'ProcessName');
  draft.Zones[1].AppWatchItems[0].ProcessName = 'fixture';
  const issue = validateDraft(draft);
  assert.equal(issue.watch, 0);
  assert.equal(issue.tab, 'watch');
  assert.equal(issue.field, 'IntervalValue');
  assert.match(watchView(draft.Zones[1]), /max="168"/);
  draft.Zones[1].AppWatchItems[0].IntervalUnit = 'Minutes';
  assert.equal(validateDraft(draft), null);
});

test('brightness validation identifies the second enabled duplicate', () => {
  const draft = structuredClone(demoConfig);
  const period = { Enabled: true, StartMinuteOfDay: 0, BrightnessPercent: 50 };
  draft.BrightnessPeriods = [period, { ...period }];
  assert.equal(validateDraft(draft).period, 1);
  draft.BrightnessPeriods[0].Enabled = false;
  assert.equal(validateDraft(draft), null);
});

test('incomplete Wi-Fi setup and blank names cannot silently replace settings', () => {
  const draft = structuredClone(demoConfig);
  draft.Zones[0].NearbySsids = ['  '];
  assert.equal(validateDraft(draft).tab, 'conditions');
  draft.Zones[0].UseCoordinates = true;
  draft.Zones[0].ConnectProfile = ' ';
  assert.equal(validateDraft(draft).field, 'ConnectProfile');
  draft.Zones[0].Name = ' ';
  assert.equal(validateDraft(draft).field, 'Name');
});

test('future observations after a clock correction are not considered ready', () => {
  assert.equal(zoneAvailability(z, {}, live, now - 240000).key, 'unknown');
});
