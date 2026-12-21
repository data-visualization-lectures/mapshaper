import assert from 'assert';
import api from '../';
import {
  gated,
  requireAction,
  isPreview,
  normalizeSampleUrl,
  getExportAction,
  getExportActionForFormat,
  getSampleFileName,
  filterReplayCommand,
  isReplayableCommand,
  isInlineDataCommand,
  getReplaySteps,
  getRestoreSteps,
  buildResumeState,
  parseResumeState,
  setReplaying,
  isReplaying,
  guardFileOutput,
  checkDownloadItems,
  getDeferredImportDecision,
  getSampleLocale,
  pickCatalogFileUrl,
  safeHttpsUrl
} from '../src/gui/gui-dataviz-preview.mjs';

var internal = api.internal;

// Minimal stand-in for window.DatavizTrialGate (dataviz-auth-client.js)
// @mode 'allow' | 'block' | 'wait-allow' | 'wait-block'
function stubGate(mode) {
  var shown = [];
  var gate = {
    shown: shown,
    isPreview: function() { return mode == 'block'; },
    require: function(action) {
      var ok = mode == 'allow' || mode == 'wait-allow';
      if (!ok) shown.push(action);
      return Promise.resolve(ok);
    },
    guard: function(action, fn) {
      return function() {
        if (mode == 'allow') return fn.apply(this, arguments);
        if (mode == 'block') {
          shown.push(action);
          return undefined;
        }
        var args = arguments, self = this;
        return gate.require(action).then(function(ok) {
          return ok ? fn.apply(self, args) : undefined;
        });
      };
    },
    configure: function() {}
  };
  return gate;
}

function withWindow(win, fn) {
  var prev = global.window;
  global.window = win;
  var restore = function() {
    if (prev === undefined) delete global.window;
    else global.window = prev;
  };
  try {
    var retn = fn();
    if (retn && typeof retn.then == 'function') {
      return retn.then(function(v) { restore(); return v; }, function(e) { restore(); throw e; });
    }
    restore();
    return retn;
  } catch (e) {
    restore();
    throw e;
  }
}

describe('gui-dataviz-preview.mjs', function () {

  describe('gated()', function () {
    it('runs synchronously without the auth client', function () {
      var ran = false;
      var retn = withWindow(undefined, function() {
        return gated('export_data', function() { ran = true; return 'x'; });
      });
      assert.equal(ran, true);
      assert.equal(retn, 'x');
    });

    it('runs synchronously when the gate allows (members)', function () {
      var gate = stubGate('allow');
      var ran = false, blocked = false;
      var retn = withWindow({DatavizTrialGate: gate}, function() {
        return gated('import_file', function() { ran = true; return 1; }, function() { blocked = true; });
      });
      assert.equal(ran, true);
      assert.equal(blocked, false);
      assert.equal(retn, 1);
      assert.deepEqual(gate.shown, []);
    });

    it('calls onBlocked and not the action in preview', function () {
      var gate = stubGate('block');
      var ran = false, blocked = false;
      withWindow({DatavizTrialGate: gate}, function() {
        gated('import_paste', function() { ran = true; }, function() { blocked = true; });
      });
      assert.equal(ran, false);
      assert.equal(blocked, true);
      assert.deepEqual(gate.shown, ['import_paste']);
    });

    it('waits for the access decision (pending -> member)', async function () {
      var gate = stubGate('wait-allow');
      var ran = false, blocked = false;
      await withWindow({DatavizTrialGate: gate}, function() {
        return gated('export_image', function() { ran = true; }, function() { blocked = true; });
      });
      assert.equal(ran, true);
      assert.equal(blocked, false);
    });

    it('waits for the access decision (pending -> preview)', async function () {
      var gate = stubGate('wait-block');
      var ran = false, blocked = false;
      await withWindow({DatavizTrialGate: gate}, function() {
        return gated('export_image', function() { ran = true; }, function() { blocked = true; });
      });
      assert.equal(ran, false);
      assert.equal(blocked, true);
    });
  });

  describe('requireAction() / isPreview()', function () {
    it('allows everything without the auth client', async function () {
      var ok = await withWindow(undefined, function() { return requireAction('import_url'); });
      assert.equal(ok, true);
      assert.equal(withWindow(undefined, isPreview), false);
    });

    it('follows the gate', async function () {
      var gate = stubGate('block');
      var ok = await withWindow({DatavizTrialGate: gate}, function() { return requireAction('import_url'); });
      assert.equal(ok, false);
      assert.deepEqual(gate.shown, ['import_url']);
      assert.equal(withWindow({DatavizTrialGate: gate}, isPreview), true);
    });
  });

  describe('normalizeSampleUrl()', function () {
    it('returns null without the auth client', function () {
      assert.equal(withWindow(undefined, function() {
        return normalizeSampleUrl('https://app.dataviz.jp/data/geo/a.topojson');
      }), null);
    });

    it('uses DatavizAccess.normalizeSampleDataUrl', function () {
      var win = {DatavizAccess: {normalizeSampleDataUrl: function(url) {
        return /^https:\/\/app\.dataviz\.jp\/data\//.test(url) ? url : null;
      }}};
      assert.equal(withWindow(win, function() {
        return normalizeSampleUrl('https://app.dataviz.jp/data/geo/a.topojson');
      }), 'https://app.dataviz.jp/data/geo/a.topojson');
      assert.equal(withWindow(win, function() {
        return normalizeSampleUrl('https://example.com/a.topojson');
      }), null);
    });
  });

  describe('export actions', function () {
    it('svg files are images, everything else is data', function () {
      assert.equal(getExportAction([{filename: 'map.svg'}]), 'export_image');
      assert.equal(getExportAction([{filename: 'a.svg'}, {filename: 'b.SVG'}]), 'export_image');
      assert.equal(getExportAction([{filename: 'map.json'}]), 'export_data');
      assert.equal(getExportAction([{filename: 'a.shp'}, {filename: 'a.dbf'}]), 'export_data');
      assert.equal(getExportAction([{filename: 'a.svg'}, {filename: 'a.csv'}]), 'export_data');
      assert.equal(getExportAction([]), 'export_data');
    });

    it('export dialog format', function () {
      assert.equal(getExportActionForFormat('svg'), 'export_image');
      assert.equal(getExportActionForFormat('topojson'), 'export_data');
      assert.equal(getExportActionForFormat('csv'), 'export_data');
    });
  });

  describe('getSampleFileName()', function () {
    it('keeps the file extension', function () {
      assert.equal(getSampleFileName('https://app.dataviz.jp/data/geo/japan-prefectures.topojson'), 'japan-prefectures.topojson');
      assert.equal(getSampleFileName('https://app.dataviz.jp/data/geo/world.geojson?v=2'), 'world.geojson');
    });

    it('decodes and cleans the name', function () {
      assert.equal(getSampleFileName('https://app.dataviz.jp/data/geo/%E6%9D%B1%E4%BA%AC%20a.topojson'), '東京_a.topojson');
      assert.equal(getSampleFileName('not a url'), null);
    });
  });

  describe('filterReplayCommand()', function () {
    function filter(str) {
      return filterReplayCommand(str, internal);
    }

    it('passes editing commands through', function () {
      assert.equal(filter('-simplify 10%'), '-simplify 10%');
      assert.equal(filter("-each 'name = \"-o\"'"), "-each 'name = \"-o\"'");
      assert.equal(filter('-simplify 10% -each "x = 1" -filter "x > 0"'), '-simplify 10% -each "x = 1" -filter "x > 0"');
      assert.equal(filter('-info'), '-info');
    });

    it('removes -o commands', function () {
      assert.equal(filter('-o format=geojson'), '');
      assert.equal(filter('-o'), '');
      assert.equal(filter('-simplify 10% -o out.json -dissolve'), '-simplify 10% -dissolve');
    });

    it('removes quoted and double-dash -o', function () {
      assert.equal(filter("'-o'"), '');
      assert.equal(filter("-simplify 10% '-o'"), '-simplify 10%');
      assert.equal(filter('-simplify 10% "-o" out.json'), '-simplify 10%');
      assert.equal(filter('--o out.json'), '');
      assert.equal(filter('-simplify 10% --o out.json'), '-simplify 10%');
      assert.equal(filter('-each "x=1" -o x.json'), '-each "x=1"');
    });

    it('removes bare commands on new lines (o out.json)', function () {
      assert.equal(filter('o out.json'), '');
      assert.equal(filter('simplify 10%\no out.json'), '-simplify 10%');
    });

    it('removes save-to= in any form', function () {
      assert.equal(filter('-info save-to=info.json'), '');
      assert.equal(filter("-info 'save-to=x'"), '');
      assert.equal(filter('-info "save-to=x"'), '');
      assert.equal(filter('-info save-to =x'), '');
      assert.equal(filter('-info save-to= x'), '');
      assert.equal(filter('-filter-fields name -info save-to=x'), '-filter-fields name');
      assert.equal(filter("-filter-fields name -info 'save-to=x'"), '-filter-fields name');
    });

    it('removes -classify with a key (writes an SVG file)', function () {
      assert.equal(filter('-classify field=pop colors=Blues key'), '');
      assert.equal(filter('-classify field=pop colors=Blues key-style=simple'), '');
      assert.equal(filter('-classify field=pop colors=Blues key-name=k'), '');
      assert.equal(filter('-classify field=pop colors=Blues -simplify 5%'), '-classify field=pop colors=Blues -simplify 5%');
    });

    it('removes -run', function () {
      assert.equal(filter("-run '\"-o out.json\"'"), '');
      assert.equal(filter("-simplify 5% -run 'cmd'"), '-simplify 5%');
    });

    it('removes file input commands', function () {
      assert.equal(filter('-i foo.shp -simplify 5%'), '-simplify 5%');
      assert.equal(filter('-include lib.js -require x'), '');
      assert.equal(filter('-external x'), '');
    });

    it('drops strings that do not parse', function () {
      assert.equal(filter('-info -save-to=x'), '');
    });
  });

  describe('isReplayableCommand() / isInlineDataCommand()', function () {
    it('checks parsed commands', function () {
      assert.equal(isReplayableCommand({name: 'simplify', options: {percentage: '10%'}}), true);
      assert.equal(isReplayableCommand({name: 'info', options: {save_to: ''}}), false);
      assert.equal(isReplayableCommand({name: 'anything', options: {save_to: 'x'}}), false);
      assert.equal(isReplayableCommand({name: 'run', options: {}}), false);
      assert.equal(isReplayableCommand(null), false);
    });

    it('finds commands that add data typed into the console', function () {
      function test(str) {
        return internal.parseConsoleCommands(str).some(isInlineDataCommand);
      }
      assert.equal(test('-add-shape geojson=\'{"type":"Point","coordinates":[1,2]}\''), true);
      assert.equal(test('-add-shape coordinates=1,2'), true);
      assert.equal(test('-shape coordinates=0,0,1,1,1,0 closed'), true);
      assert.equal(test('-simplify 10% -each "x = 1"'), false);
      assert.equal(test('-rectangle bbox=0,0,1,1'), false);
    });
  });

  describe('getReplaySteps()', function () {
    var loads = [{sample: 0, entries: ['-i japan.topojson']}];

    it('maps -i entries to samples and filters commands', function () {
      var steps = getReplaySteps([
        '-i japan.topojson',
        '-simplify percentage=10%',
        '-o format=geojson',
        '-i other.shp',
        '-dissolve -o out.json',
        '-each "n = 1"'
      ], loads, internal);
      assert.deepEqual(steps, [
        {type: 'sample', sample: 0},
        {type: 'commands', str: '-simplify percentage=10%'},
        {type: 'commands', str: '-dissolve'},
        {type: 'commands', str: '-each "n = 1"'}
      ]);
    });

    it('matches files from a zip file by the recorded names', function () {
      // sample URL: .../municipalities.zip -> two shapefiles with other names
      var zipLoads = [{sample: 0, entries: ['-i cities.shp', '-i towns.shp']}];
      var steps = getReplaySteps([
        '-i cities.shp', '-i towns.shp', '-simplify 5%'
      ], zipLoads, internal);
      assert.deepEqual(steps, [
        {type: 'sample', sample: 0},
        {type: 'commands', str: '-simplify 5%'}
      ]);
    });

    it('keeps samples with the same file name apart', function () {
      var twoLoads = [
        {sample: 0, entries: ['-i data.topojson']},
        {sample: 1, entries: ['-i data.topojson']}
      ];
      var steps = getReplaySteps(['-i data.topojson', '-simplify 5%', '-i data.topojson'], twoLoads, internal);
      assert.deepEqual(steps, [
        {type: 'sample', sample: 0},
        {type: 'commands', str: '-simplify 5%'},
        {type: 'sample', sample: 1}
      ]);
    });

    it('replays the same sample twice when it was loaded twice', function () {
      var twice = [{sample: 0, entries: ['-i a.shp', '-i b.shp']}, {sample: 0, entries: ['-i a.shp', '-i b.shp']}];
      var steps = getReplaySteps(['-i a.shp', '-i b.shp', '-i a.shp', '-i b.shp'], twice, internal);
      assert.deepEqual(steps, [{type: 'sample', sample: 0}, {type: 'sample', sample: 0}]);
    });

    it('falls back to the sample loads when the history has no imports', function () {
      var state = {
        samples: [{url: 'a'}, {url: 'b'}],
        loads: [{sample: 1, entries: ['-i b.json']}],
        commands: []
      };
      assert.deepEqual(getRestoreSteps(state, internal), [{type: 'sample', sample: 1}]);
      state.loads = [];
      assert.deepEqual(getRestoreSteps(state, internal), [{type: 'sample', sample: 0}, {type: 'sample', sample: 1}]);
    });
  });

  describe('resume state', function () {
    function normalize(url) {
      return /^https:\/\/app\.dataviz\.jp\/data\/[^%]+$/.test(url) ? url : null;
    }
    var samples = [
      {catalogId: 'geo-japan', url: 'https://app.dataviz.jp/data/geo/japan.topojson',
        source: '地球地図日本（国土地理院）', sourceUrl: 'https://www.gsi.go.jp/kankyochiri/gm_jpn.html'}
    ];
    var loads = [{sample: 0, entries: ['-i japan.topojson']}];

    it('round trip', function () {
      var state = buildResumeState(samples, loads, ['-i japan.topojson', '-simplify 10%']);
      var json = JSON.parse(JSON.stringify(state));
      var parsed = parseResumeState(json, normalize);
      assert.deepEqual(parsed.samples, samples);
      assert.deepEqual(parsed.loads, loads);
      assert.deepEqual(parsed.commands, ['-i japan.topojson', '-simplify 10%']);
    });

    it('drops console commands when the state is too large', function () {
      var big = '-each "x = \'' + 'a'.repeat(2000) + '\'"';
      var state = buildResumeState(samples, loads, ['-i japan.topojson', big, big], 3000);
      assert.deepEqual(state.commands, ['-i japan.topojson']);
    });

    it('rejects invalid states', function () {
      assert.equal(parseResumeState(null, normalize), null);
      assert.equal(parseResumeState({v: 1, samples: samples}, normalize), null);
      assert.equal(parseResumeState({v: 2, samples: {}}, normalize), null);
      // URL outside the sample area
      assert.equal(parseResumeState({v: 2, samples: [{url: 'https://evil.example/a.json'}]}, normalize), null);
    });

    it('cleans sample entries, loads and commands', function () {
      var parsed = parseResumeState({
        v: 2,
        samples: [
          {catalogId: '<bad id>', url: samples[0].url, source: 42},
          {url: 'https://evil.example/x.json'}
        ],
        loads: [
          {sample: 0, entries: ['-i japan.topojson']},
          {sample: 1, entries: ['-i x.json']},      // invalid sample
          {sample: '__proto__', entries: ['-i a']},
          {sample: 0, entries: ['-o x.json']},      // not an import
          {sample: 0, entries: []}
        ],
        commands: ['-i japan.topojson', 7, '', {}]
      }, normalize);
      assert.equal(parsed.samples.length, 2);
      assert.equal(parsed.samples[0].catalogId, null);
      assert.equal(parsed.samples[0].source, '');
      assert.equal(parsed.samples[1], null);
      assert.deepEqual(parsed.loads, [{sample: 0, entries: ['-i japan.topojson']}]);
      assert.deepEqual(parsed.commands, ['-i japan.topojson']);
    });
  });

  describe('file output (WriteFilesProxy)', function () {
    afterEach(function() {
      while (isReplaying()) setReplaying(false);
    });

    it('writes when allowed', function () {
      var wrote = false, doneArgs = null;
      withWindow({DatavizTrialGate: stubGate('allow')}, function() {
        guardFileOutput([{filename: 'a.json'}], function() { wrote = true; }, function() { doneArgs = arguments; });
      });
      assert.equal(wrote, true);
      assert.equal(doneArgs, null);
    });

    it('calls done() without an error when the gate stops it', function () {
      var gate = stubGate('block');
      var wrote = false, doneArgs = null;
      withWindow({DatavizTrialGate: gate}, function() {
        guardFileOutput([{filename: 'a.svg'}], function() { wrote = true; }, function() { doneArgs = Array.from(arguments); });
      });
      assert.equal(wrote, false);
      assert.deepEqual(doneArgs, []);
      assert.deepEqual(gate.shown, ['export_image']);
    });

    it('writes nothing while replaying (members too)', function () {
      var gate = stubGate('allow');
      var wrote = false, doneArgs = null;
      setReplaying(true);
      withWindow({DatavizTrialGate: gate}, function() {
        guardFileOutput([{filename: 'a.json'}], function() { wrote = true; }, function() { doneArgs = Array.from(arguments); });
      });
      setReplaying(false);
      assert.equal(wrote, false);
      assert.deepEqual(doneArgs, []);
      assert.equal(isReplaying(), false);
    });
  });

  describe('checkDownloadItems()', function () {
    var access = {normalizeSampleDataUrl: function(url) {
      return /^https:\/\/app\.dataviz\.jp\/data\//.test(url) ? url.replace('//app.dataviz.jp/data/./', '//app.dataviz.jp/data/') : null;
    }};
    function items() {
      return [{url: 'https://app.dataviz.jp/data/./geo/a.topojson'}, {url: 'https://example.com/b.json'}];
    }

    it('keeps everything without the auth client', async function () {
      var list = await withWindow(undefined, function() { return checkDownloadItems(items()); });
      assert.equal(list.length, 2);
    });

    it('preview: keeps (normalized) sample URLs, drops others', async function () {
      var gate = stubGate('block');
      var list = await withWindow({DatavizTrialGate: gate, DatavizAccess: access}, function() {
        return checkDownloadItems(items());
      });
      assert.deepEqual(list.map(function(o) { return o.url; }), ['https://app.dataviz.jp/data/geo/a.topojson']);
      assert.deepEqual(gate.shown, ['import_url']);
    });

    it('preview: no gate for sample URLs only', async function () {
      var gate = stubGate('block');
      var list = await withWindow({DatavizTrialGate: gate, DatavizAccess: access}, function() {
        return checkDownloadItems(items().slice(0, 1));
      });
      assert.equal(list.length, 1);
      assert.deepEqual(gate.shown, []);
    });

    it('members: keeps everything', async function () {
      var list = await withWindow({DatavizTrialGate: stubGate('allow'), DatavizAccess: access}, function() {
        return checkDownloadItems(items());
      });
      assert.equal(list.length, 2);
    });
  });

  describe('getDeferredImportDecision()', function () {
    var base = {gate: true, event: null, restoring: false, preview: false, resumeInUrl: true, elapsed: 0};
    function decide(o) {
      return getDeferredImportDecision(Object.assign({}, base, o));
    }

    it('drops the files only when the session was restored', function () {
      assert.equal(decide({event: {restored: 'full'}}), 'discard');
      assert.equal(decide({event: {restored: 'none'}}), 'load');
      assert.equal(decide({event: {restored: 'sample_only', sampleId: 'geo-x'}}), 'sample');
      assert.equal(decide({event: {restored: 'sample_only', sampleId: null}}), 'load');
    });

    it('loads the files without the auth client', function () {
      assert.equal(decide({gate: false}), 'load');
    });

    it('waits while the auth client may still restore the session', function () {
      assert.equal(decide({}), 'wait');
      assert.equal(decide({restoring: true, resumeInUrl: false, elapsed: 60000}), 'wait');
    });

    it('loads the files when no restore will happen', function () {
      assert.equal(decide({preview: true}), 'load');
      assert.equal(decide({resumeInUrl: false}), 'load');
      assert.equal(decide({elapsed: 20000}), 'load');
      assert.equal(decide({elapsed: 100, timeout: 50}), 'load');
    });
  });

  describe('catalog file URL', function () {
    function normalize(url) { return url; }
    var entry = {
      id: 'x',
      fileUrl: 'https://app.dataviz.jp/data/ja/a.json',
      fileUrlEn: 'https://app.dataviz.jp/data/a.json'
    };
    var withVariants = {
      id: 'y',
      variants: [
        {label: '1', fileUrl: 'https://app.dataviz.jp/data/ja/v1.json', fileUrlEn: 'https://app.dataviz.jp/data/v1.json'},
        {label: '2', fileUrl: 'https://app.dataviz.jp/data/ja/v2.json', fileUrlEn: 'https://app.dataviz.jp/data/v2.json'}
      ]
    };

    it('uses fileUrlEn for English', function () {
      assert.equal(pickCatalogFileUrl(entry, 'ja', null, normalize), entry.fileUrl);
      assert.equal(pickCatalogFileUrl(entry, 'en', null, normalize), entry.fileUrlEn);
      assert.equal(pickCatalogFileUrl({fileUrl: 'u'}, 'en', null, normalize), 'u');
    });

    it('uses the selected variant', function () {
      assert.equal(pickCatalogFileUrl(withVariants, 'ja', 'https://app.dataviz.jp/data/v2.json', normalize),
        'https://app.dataviz.jp/data/ja/v2.json');
      assert.equal(pickCatalogFileUrl(withVariants, 'en', 'https://app.dataviz.jp/data/ja/v2.json', normalize),
        'https://app.dataviz.jp/data/v2.json');
      // unknown variant: the first one
      assert.equal(pickCatalogFileUrl(withVariants, 'en', null, normalize), 'https://app.dataviz.jp/data/v1.json');
    });

    it('locale', function () {
      function win(href, cookie, lang) {
        return {location: {href: href}, document: {cookie: cookie || '', documentElement: {lang: 'ja'}}, navigator: {language: lang || ''}};
      }
      assert.equal(getSampleLocale(win('https://x.dataviz.jp/?lang=en')), 'en');
      assert.equal(getSampleLocale(win('https://x.dataviz.jp/', 'locale=en')), 'en');
      assert.equal(getSampleLocale(win('https://x.dataviz.jp/', '', 'ja-JP')), 'ja');
      assert.equal(getSampleLocale(win('https://x.dataviz.jp/', '', 'en-US')), 'en');
    });
  });

  describe('safeHttpsUrl()', function () {
    it('accepts https only', function () {
      assert.equal(safeHttpsUrl('https://www.gsi.go.jp/'), 'https://www.gsi.go.jp/');
      assert.equal(safeHttpsUrl('http://www.gsi.go.jp/'), null);
      assert.equal(safeHttpsUrl('javascript:alert(1)'), null);
      assert.equal(safeHttpsUrl('https://user:pw@example.com/'), null);
      assert.equal(safeHttpsUrl(''), null);
    });
  });
});

// The web console must not read files (the preview gate relies on this; files can only
// be read through the import control, which is gated)
describe('web console file commands (regression)', function () {
  function inBrowser(fn) {
    return withWindow({document: {}}, fn);
  }

  ['-i foo.shp', 'i foo.shp', '-simplify 10% -i foo.shp', '-include lib.js', '-require lib', '-external x'].forEach(function(cmd) {
    it('blocks: ' + cmd, function () {
      assert.throws(function() {
        inBrowser(function() { internal.parseConsoleCommands(cmd); });
      }, /cannot be run in the browser/);
    });
  });

  it('allows editing commands', function () {
    var commands = inBrowser(function() { return internal.parseConsoleCommands('-simplify 10%'); });
    assert.equal(commands[0].name, 'simplify');
  });
});
