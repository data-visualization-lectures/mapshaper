// dataviz.jp sample data for the mapshaper web UI:
// - "サンプルデータで試す" buttons that open the shared <dataviz-sample-picker>
// - a source credit line for loaded samples
// - preview mode: state for restoring the session after sign-up (samples + command history)
// - spacing for the preview trial bar, which is fixed to the bottom of the window

import { internal } from './gui-core';
import { GUI } from './gui-lib';
import { setLoggingForGUI } from './gui-proxy';
import {
  PREVIEW_TOOL_ID,
  configureTrialGate,
  normalizeSampleUrl,
  getSampleFileName,
  buildResumeState,
  parseResumeState,
  getReplaySteps,
  safeHttpsUrl
} from './gui-dataviz-preview.mjs';

var PICKER_TAG = 'dataviz-sample-picker';
var DEFAULT_APP_URL = 'https://app.dataviz.jp';

function getAppUrl() {
  return window.datavizAuthUrl || DEFAULT_APP_URL;
}

export function DatavizSampleControl(gui, importControl) {
  var samples = {}; // {<file name>: {catalogId, url, source, sourceUrl}}
  var lastCatalogId = null;
  var picker = null;
  var buttons = ['dvz-sample-btn', 'add-sample-btn'].map(function(id) {
    return document.getElementById(id);
  }).filter(Boolean);

  gui.on('sample_imported', function(e) {
    var d = e.data || {};
    if (!d.name || !d.url) return;
    samples[d.name] = {
      catalogId: d.catalogId || null,
      url: d.url,
      source: d.source || '',
      sourceUrl: d.sourceUrl || ''
    };
    if (d.catalogId) lastCatalogId = d.catalogId;
    showCredits();
  });

  configureTrialGate({
    toolId: PREVIEW_TOOL_ID,
    serializeState: serializeState,
    restoreState: restoreState,
    getSampleId: function() { return lastCatalogId; }
  });
  document.addEventListener('dataviz-trial-resume', onTrialResume);
  initTrialBarSpacing(gui);
  loadPicker();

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

  function showCredits() {
    var container = document.querySelector('#mshp-main-page .map-area');
    if (!container) return;
    var seen = {};
    var credits = Object.keys(samples).map(function(name) {
      return samples[name];
    }).filter(function(o) {
      if (!o.source || seen[o.source]) return false;
      seen[o.source] = true;
      return true;
    });
    var el = document.getElementById('dvz-sample-credit');
    if (!el) {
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

  // ---- Restore after sign-up ----

  function serializeState() {
    return buildResumeState(samples, gui.session.getCommands());
  }

  async function restoreState(raw) {
    var state = parseResumeState(raw, normalizeSampleUrl);
    if (!state) throw new Error('Invalid mapshaper preview state');
    var loaded = 0;
    // Replayed commands print the same messages as before (e.g. "Repaired 4 intersections");
    // don't show them as popups. Errors stop the replay and are logged to the browser console.
    internal.setLoggingFunctions(function() {
      internal.logArgs(arguments);
    }, quietStop, quietStop);
    try {
      loaded = await replay(getRestoreSteps(state), state.samples);
    } finally {
      if (!document.body.classList.contains('console-open')) {
        setLoggingForGUI(gui); // restore the default (popup) messages
      }
    }
    if (loaded === 0) throw new Error('Unable to load the sample data');
  }

  function getRestoreSteps(state) {
    var steps = getReplaySteps(state.commands, state.samples);
    if (!steps.some(function(step) { return step.type == 'sample'; })) {
      // no import in the history (e.g. dropped because the state was too large)
      return Object.keys(state.samples).map(function(name) {
        return {type: 'sample', name: name};
      });
    }
    if (!steps.every(canReplay)) {
      // commands that can't be parsed: restore the samples only
      return steps.filter(function(step) { return step.type == 'sample'; });
    }
    return steps;
  }

  async function replay(steps, samples) {
    var loaded = 0;
    for (var step of steps) {
      if (step.type == 'sample') {
        if (await importSample(samples[step.name])) {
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

  function canReplay(step) {
    if (step.type != 'commands') return true;
    try {
      internal.parseConsoleCommands(step.str);
      return true;
    } catch (e) {
      return false;
    }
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
    if (d.restored != 'sample_only' || !d.sampleId) return;
    if (importControl.hasDataOrPendingImport()) return;
    loadCatalogSample(d.sampleId);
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
    var url = compatible ? normalizeSampleUrl(entry.fileUrl) : null;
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
