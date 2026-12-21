// dataviz.jp sample data for the mapshaper web UI:
// - "サンプルデータで試す" buttons that open the shared <dataviz-sample-picker>
// - a source credit line for loaded samples
// - preview mode: state for restoring the session after sign-up (samples + command history)
// - spacing for the preview trial bar, which is fixed to the bottom of the window
//
// About replaying the saved command history after sign-up:
// The history is replayed by the console (gui.console.runMapshaperCommands()), including
// commands that evaluate JavaScript expressions (-each, -filter, -calc, -if, -define, ...).
// The saved state is read from this origin's localStorage, so it can only be written by
// scripts running on this origin or by the visitor themselves (e.g. in the dev tools);
// both can run the same expressions in the console directly. Replaying them is therefore not
// treated as a new privilege. What the replay does not do: read files (-i, -include,
// -require, -external), write files (-o, save-to=, -classify key; file output is also
// skipped while replaying, see guardFileOutput()), or run generated commands (-run).
// Sample URLs in the state are checked with DatavizAccess.normalizeSampleDataUrl().

import { internal, mapshaper, stop } from './gui-core';
import { GUI } from './gui-lib';
import { setLoggingForGUI, setLoggingFunctions, getLoggingFunctions } from './gui-proxy';
import {
  PREVIEW_TOOL_ID,
  configureTrialGate,
  getTrialGate,
  isPreview,
  requireAction,
  normalizeSampleUrl,
  getSampleFileName,
  buildResumeState,
  parseResumeState,
  getRestoreSteps,
  isInlineDataCommand,
  setReplaying,
  getDeferredImportDecision,
  getSampleLocale,
  pickCatalogFileUrl,
  safeHttpsUrl
} from './gui-dataviz-preview.mjs';

var PICKER_TAG = 'dataviz-sample-picker';
var DEFAULT_APP_URL = 'https://app.dataviz.jp';
var DEFERRED_IMPORT_POLL_MS = 300;

function getAppUrl() {
  return window.datavizAuthUrl || DEFAULT_APP_URL;
}

export function DatavizSampleControl(gui, importControl) {
  // Loaded samples, in load order. Keyed by URL (not by file name: different samples can
  // have the same file name). Object.create(null): keys come from URLs.
  var samples = [];          // [{catalogId, url, source, sourceUrl}]
  var sampleIndex = Object.create(null); // {<url>: <index in samples>}
  var loads = [];            // [{sample: <index>, entries: ['-i <name> ...']}]
  var sampleDatasets = [];   // [<index>] -> datasets added by the sample (for the credit line)
  var resumeSampleUrls = Object.create(null); // {<catalogId>: <url>} from the saved state
  var restoreStarted = false;
  var lastCatalogId = null;
  var picker = null;
  var buttons = ['dvz-sample-btn', 'add-sample-btn'].map(function(id) {
    return document.getElementById(id);
  }).filter(Boolean);

  gui.on('sample_imported', function(e) {
    var d = e.data || {};
    if (!d.url) return;
    var i = sampleIndex[d.url];
    if (i === undefined) {
      i = samples.length;
      sampleIndex[d.url] = i;
      samples.push({
        catalogId: d.catalogId || null,
        url: d.url,
        source: d.source || '',
        sourceUrl: d.sourceUrl || ''
      });
      sampleDatasets.push([]);
    } else if (d.catalogId) {
      // keep the latest credit info
      Object.assign(samples[i], {
        catalogId: d.catalogId,
        source: d.source || samples[i].source,
        sourceUrl: d.sourceUrl || samples[i].sourceUrl
      });
    }
    sampleDatasets[i] = sampleDatasets[i].concat(d.datasets || []);
    if (Array.isArray(d.entries) && d.entries.length > 0) {
      loads.push({sample: i, entries: d.entries.slice()});
    }
    if (d.catalogId) lastCatalogId = d.catalogId;
    showCredits();
  });
  gui.model.on('update', showCredits);

  configureTrialGate({
    toolId: PREVIEW_TOOL_ID,
    serializeState: serializeState,
    restoreState: restoreState,
    getSampleId: function() { return lastCatalogId; }
  });
  document.addEventListener('dataviz-trial-resume', onTrialResume);
  guardInlineDataCommands();
  initTrialBarSpacing(gui);
  loadPicker();
  var deferredImport = importControl.hasDeferredImport() ? waitForResume() : null;

  function loadPicker() {
    if (!buttons.length || !window.customElements) return;
    if (!window.customElements.get(PICKER_TAG)) {
      var script = document.createElement('script');
      script.src = getAppUrl() + '/lib/dataviz-sample-picker.js';
      script.async = true;
      script.onerror = function() {
        console.warn('[mapshaper] Unable to load the sample picker');
      };
      document.head.appendChild(script);
    }
    window.customElements.whenDefined(PICKER_TAG).then(initPicker);
  }

  function initPicker() {
    picker = document.createElement(PICKER_TAG);
    document.body.appendChild(picker);
    if (typeof picker.setToolContext == 'function') {
      picker.setToolContext(PREVIEW_TOOL_ID);
    }
    picker.addEventListener('sample-data-selected', onSampleSelected);
    buttons.forEach(function(btn) {
      btn.addEventListener('click', function(e) {
        e.preventDefault();
        e.stopPropagation();
        picker.open();
      });
      btn.classList.remove('hidden');
    });
  }

  function onSampleSelected(e) {
    var d = e.detail || {};
    if (typeof d.url != 'string' || !d.url) return;
    importSample({
      url: d.url,
      catalogId: d.catalogId || null,
      source: d.source || '',
      sourceUrl: d.sourceUrl || ''
    });
  }

  // Resolves to true if the sample was imported
  function importSample(o) {
    return importControl.importSampleFromUrl(o.url, {
      name: getSampleFileName(o.url),
      quick: true,
      catalogId: o.catalogId,
      source: o.source,
      sourceUrl: o.sourceUrl
    }).catch(function(err) {
      console.error(err);
      return false;
    });
  }

  // Credit line for the samples that still have data on the map
  function showCredits() {
    var container = document.querySelector('#mshp-main-page .map-area');
    if (!container) return;
    var current = gui.model.getDatasets();
    var seen = Object.create(null);
    var credits = samples.filter(function(o, i) {
      if (!o.source || seen[o.source]) return false;
      var present = sampleDatasets[i].some(function(dataset) {
        return current.includes(dataset) && dataset.layers && dataset.layers.length > 0;
      });
      if (present) seen[o.source] = true;
      return present;
    });
    var el = document.getElementById('dvz-sample-credit');
    if (!el) {
      if (!credits.length) return;
      el = document.createElement('div');
      el.id = 'dvz-sample-credit';
      el.className = 'dvz-sample-credit';
      container.appendChild(el);
    }
    el.textContent = '';
    el.hidden = credits.length === 0;
    if (!credits.length) return;
    el.appendChild(document.createTextNode('出典: '));
    credits.forEach(function(o, i) {
      var href = safeHttpsUrl(o.sourceUrl);
      var item;
      if (i > 0) el.appendChild(document.createTextNode('、'));
      if (href) {
        item = document.createElement('a');
        item.href = href;
        item.target = '_blank';
        item.rel = 'noopener noreferrer';
      } else {
        item = document.createElement('span');
      }
      item.textContent = o.source;
      el.appendChild(item);
    });
  }

  // In preview, commands that add data typed into the console are stopped by the console
  // (gate import_paste). This also stops them when they are generated by -run.
  function guardInlineDataCommands() {
    var cmd = mapshaper.cmd;
    wrap('addShape', 'add-shape', 2);
    wrap('shape', 'shape', 1);

    function wrap(fname, name, optsArg) {
      var fn = cmd && cmd[fname];
      if (typeof fn != 'function') return;
      cmd[fname] = function() {
        if (isPreview() && isInlineDataCommand({name: name, options: arguments[optsArg] || {}})) {
          requireAction('import_paste'); // shows the sign-up dialog
          stop('Adding data from the console requires sign-up');
        }
        return fn.apply(this, arguments);
      };
    }
  }

  // ---- Restore after sign-up ----

  function serializeState() {
    return buildResumeState(samples, loads, gui.session.getCommands());
  }

  async function restoreState(raw) {
    restoreStarted = true;
    var state = parseResumeState(raw, normalizeSampleUrl);
    if (!state) throw new Error('Invalid mapshaper preview state');
    state.samples.forEach(function(o) {
      if (o && o.catalogId) resumeSampleUrls[o.catalogId] = o.url;
    });
    var loaded = 0;
    // Replayed commands print the same messages as before (e.g. "Repaired 4 intersections");
    // don't show them as popups. Errors stop the replay and are logged to the browser console.
    var prevLogging = getLoggingFunctions();
    var quiet = {
      message: function() { internal.logArgs(arguments); },
      error: quietStop,
      stop: quietStop
    };
    setLoggingFunctions(quiet.message, quiet.error, quiet.stop);
    setReplaying(true);
    try {
      loaded = await replay(getRestoreSteps(state, internal), state.samples);
    } finally {
      setReplaying(false);
      restoreLogging(quiet, prevLogging);
    }
    if (loaded === 0) throw new Error('Unable to load the sample data');
  }

  // Put back the logging functions that were set before the replay, unless they were
  // changed during the replay (e.g. the console was opened or closed)
  function restoreLogging(quiet, prev) {
    var current = getLoggingFunctions();
    if (!current || current.message !== quiet.message) return;
    if (prev) {
      setLoggingFunctions(prev.message, prev.error, prev.stop);
    } else if (!gui.consoleIsOpen()) {
      setLoggingForGUI(gui); // the default (popup) messages
    }
  }

  async function replay(steps, stateSamples) {
    var loaded = 0;
    for (var step of steps) {
      if (step.type == 'sample') {
        if (await importSample(stateSamples[step.sample])) {
          loaded++;
        } else {
          break; // later commands may depend on this sample
        }
      } else if (loaded > 0) {
        if (!await runCommands(step.str)) {
          console.warn('[mapshaper] Unable to replay command:', step.str);
          break;
        }
      }
    }
    return loaded;
  }

  function quietStop() {
    var msg = GUI.formatMessageArgs(arguments);
    console.warn('[mapshaper] ' + msg);
    throw new Error(msg);
  }

  function runCommands(str) {
    return new Promise(function(resolve) {
      try {
        gui.console.runMapshaperCommands(str, function(err, flags) {
          if (flags) gui.clearMode();
          resolve(!err);
        });
      } catch (e) {
        resolve(false);
      }
    });
  }

  // Signed up in another browser (no saved state) or the state could not be restored:
  // load the sample from the catalog, if nothing has been loaded yet.
  function onTrialResume(e) {
    var d = e.detail || {};
    if (deferredImport) {
      deferredImport.onEvent(d);
      return;
    }
    if (d.restored == 'sample_only' && d.sampleId && !importControl.hasDataOrPendingImport()) {
      loadCatalogSample(d.sampleId);
    }
  }

  // Files in the page URL (?files= / ?data_url=) when the page was opened with dvz_resume:
  // dropped if the session is restored ('full'), loaded otherwise (no restore, the catalog
  // sample could not be loaded, or no word from the auth client).
  function waitForResume() {
    var startTime = Date.now();
    var eventDetail = null;
    var done = false;
    var timer = setInterval(check, DEFERRED_IMPORT_POLL_MS);
    setTimeout(check, 0);

    function check() {
      if (done) return;
      var gate = getTrialGate();
      var decision = getDeferredImportDecision({
        gate: !!gate,
        event: eventDetail,
        restoring: restoreStarted,
        preview: isPreview(),
        resumeInUrl: new URLSearchParams(window.location.search).has('dvz_resume'),
        elapsed: Date.now() - startTime
      });
      if (decision == 'wait') return;
      done = true;
      clearInterval(timer);
      deferredImport = null;
      if (decision == 'discard') {
        importControl.releaseDeferredImport(false);
      } else if (decision == 'sample') {
        var sampleId = eventDetail.sampleId;
        Promise.resolve(importControl.hasDataOrPendingImport() ? false : loadCatalogSample(sampleId))
          .then(function(ok) {
            importControl.releaseDeferredImport(!ok);
          });
      } else {
        importControl.releaseDeferredImport(true);
      }
    }

    return {
      onEvent: function(detail) {
        eventDetail = detail;
        check();
      }
    };
  }

  async function loadCatalogSample(catalogId) {
    var entry;
    try {
      var resp = await fetch(getAppUrl() + '/catalog.json');
      var catalog = resp.ok ? await resp.json() : null;
      var entries = catalog && Array.isArray(catalog.entries) ? catalog.entries : [];
      entry = entries.find(function(o) { return o && o.id === catalogId; });
    } catch (err) {
      console.warn('[mapshaper] Unable to load the sample catalog', err);
      return false;
    }
    var tools = entry && Array.isArray(entry.compatibleTools) ? entry.compatibleTools : [];
    var compatible = tools.some(function(token) {
      return String(token).split('/')[0] == PREVIEW_TOOL_ID;
    });
    // the variant loaded before sign-up is known if the saved state was read
    var fileUrl = compatible ? pickCatalogFileUrl(entry, getSampleLocale(),
      resumeSampleUrls[catalogId] || null, normalizeSampleUrl) : null;
    var url = fileUrl ? normalizeSampleUrl(fileUrl) : null;
    if (!url || importControl.hasDataOrPendingImport()) return false;
    return importSample({
      url: url,
      catalogId: catalogId,
      source: typeof entry.source == 'string' ? entry.source : '',
      sourceUrl: typeof entry.sourceUrl == 'string' ? entry.sourceUrl : ''
    });
  }
}

// The preview trial bar (<dataviz-trial-gate>, shadow DOM) is fixed to the bottom of
// the window and would cover the bottom of the map and the console input.
// While it is visible, raise the bottom of the main areas by its height.
function initTrialBarSpacing(gui) {
  var current = -1;
  var timer = null;

  function update() {
    timer = null;
    var el = document.querySelector('dataviz-trial-gate');
    var bar = el && el.barVisible && el.shadowRoot ? el.shadowRoot.querySelector('.dvg-bar') : null;
    var height = bar ? Math.ceil(bar.getBoundingClientRect().height) : 0;
    if (height == current) return;
    var resize = current > 0 || height > 0;
    current = height;
    document.body.style.setProperty('--dvz-trial-bar-height', height + 'px');
    document.body.classList.toggle('dvz-trial-bar', height > 0);
    if (resize) gui.dispatchEvent('resize');
  }

  function schedule() {
    if (timer === null) timer = setTimeout(update, 0);
  }

  document.addEventListener('dataviz-access-change', schedule);
  // clicks inside the gate's shadow DOM (e.g. the bar's close button) are retargeted to the host
  document.addEventListener('click', function(e) {
    if (e.target && e.target.tagName == 'DATAVIZ-TRIAL-GATE') schedule();
  }, true);
  window.addEventListener('resize', schedule);
  schedule();
}
