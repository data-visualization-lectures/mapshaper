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
  getReplaySteps,
  buildResumeState,
  parseResumeState,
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
    it('passes editing commands through', function () {
      assert.equal(filterReplayCommand('-simplify 10%'), '-simplify 10%');
      assert.equal(filterReplayCommand("-each 'name = \"-o\"'"), "-each 'name = \"-o\"'");
    });

    it('removes -o commands', function () {
      assert.equal(filterReplayCommand('-o format=geojson'), '');
      assert.equal(filterReplayCommand('-simplify 10% -o out.json -dissolve'), '-simplify 10% -dissolve');
    });

    it('removes save-to= commands', function () {
      assert.equal(filterReplayCommand('-info save-to=info.json'), '');
      assert.equal(filterReplayCommand('-filter-fields name -info save-to=x'), '-filter-fields name');
    });

    it('removes file input commands', function () {
      assert.equal(filterReplayCommand('-i foo.shp -simplify 5%'), '-simplify 5%');
      assert.equal(filterReplayCommand('-include lib.js -require x'), '');
    });
  });

  describe('getReplaySteps()', function () {
    var samples = {'japan.topojson': {url: 'https://app.dataviz.jp/data/geo/japan.topojson'}};

    it('maps -i entries to samples and filters commands', function () {
      var steps = getReplaySteps([
        '-i japan.topojson',
        '-simplify percentage=10%',
        '-o format=geojson',
        '-i other.shp',
        '-dissolve -o out.json'
      ], samples);
      assert.deepEqual(steps, [
        {type: 'sample', name: 'japan.topojson'},
        {type: 'commands', str: '-simplify percentage=10%'},
        {type: 'commands', str: '-dissolve'}
      ]);
    });

    it('accepts -i entries with import options', function () {
      assert.deepEqual(getReplaySteps(['-i japan.topojson snap'], samples),
        [{type: 'sample', name: 'japan.topojson'}]);
    });
  });

  describe('resume state', function () {
    function normalize(url) {
      return /^https:\/\/app\.dataviz\.jp\/data\/[^%]+$/.test(url) ? url : null;
    }
    var samples = {
      'japan.topojson': {catalogId: 'geo-japan', url: 'https://app.dataviz.jp/data/geo/japan.topojson',
        source: '地球地図日本（国土地理院）', sourceUrl: 'https://www.gsi.go.jp/kankyochiri/gm_jpn.html'}
    };

    it('round trip', function () {
      var state = buildResumeState(samples, ['-i japan.topojson', '-simplify 10%']);
      var json = JSON.parse(JSON.stringify(state));
      var parsed = parseResumeState(json, normalize);
      assert.deepEqual(parsed.samples, samples);
      assert.deepEqual(parsed.commands, ['-i japan.topojson', '-simplify 10%']);
    });

    it('drops console commands when the state is too large', function () {
      var big = '-each "x = \'' + 'a'.repeat(2000) + '\'"';
      var state = buildResumeState(samples, ['-i japan.topojson', big, big], 3000);
      assert.deepEqual(state.commands, ['-i japan.topojson']);
    });

    it('rejects invalid states', function () {
      assert.equal(parseResumeState(null, normalize), null);
      assert.equal(parseResumeState({v: 2, samples: samples}, normalize), null);
      assert.equal(parseResumeState({v: 1, samples: []}, normalize), null);
      // URL outside the sample area
      assert.equal(parseResumeState({v: 1, samples: {'a.json': {url: 'https://evil.example/a.json'}}}, normalize), null);
    });

    it('cleans sample entries and commands', function () {
      var parsed = parseResumeState({
        v: 1,
        samples: {
          'japan.topojson': {catalogId: '<bad id>', url: samples['japan.topojson'].url, source: 42},
          'bad name.json': {url: 'https://app.dataviz.jp/data/geo/x.json'}
        },
        commands: ['-i japan.topojson', 7, '', {}]
      }, normalize);
      assert.deepEqual(Object.keys(parsed.samples), ['japan.topojson']);
      assert.equal(parsed.samples['japan.topojson'].catalogId, null);
      assert.equal(parsed.samples['japan.topojson'].source, '');
      assert.deepEqual(parsed.commands, ['-i japan.topojson']);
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
