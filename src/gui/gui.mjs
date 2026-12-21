// This is the entry point for bundling mapshaper's web UI

import { ImportControl } from './gui-import-control';
import { SimplifyControl } from './gui-simplify-control';
import { Console } from './gui-console';
import { AlertControl } from './gui-alert';
import { RepairControl } from './gui-repair-control';
import { ExportControl } from './gui-export-control';
import { LayerControl } from './gui-layer-control';
import { GuiInstance } from './gui-instance';
import { onload } from './dom-utils';
import { GUI } from './gui-lib';
import { El } from './gui-el';
import { DatavizSampleControl } from './gui-dataviz-samples.mjs';
import { isPreview, normalizeSampleUrl } from './gui-dataviz-preview.mjs';

onload(function() {
  if (!GUI.browserIsSupported()) {
    El("#mshp-not-supported").show();
    return;
  }
  startEditing();
});

function getManifest() {
  return window.mapshaper.manifest || {}; // kludge -- bin/mapshaper-gui sets this
}

function getImportOpts(manifest) {
  var vars = GUI.getUrlVars();
  var opts = {};
  if (manifest.files) {
    opts.files = manifest.files.concat();
  } else {
    opts.files = [];
  }
  // dataviz.jp preview: when returning from sign-up (dvz_resume), the session may be
  // restored from the saved state. The files in the URL are held until that is known
  // (dropped if the session was restored, loaded otherwise; see DatavizSampleControl).
  var resuming = !!vars.dvz_resume;
  if (vars.files) {
    if (resuming) {
      opts.deferred_files = vars.files.split(',');
    } else {
      opts.files = opts.files.concat(vars.files.split(','));
    }
  }
  // ?data_url=<url> (dataviz.jp convention): import one file with default options.
  // Sample URLs are normalized; other URLs are checked by the preview gate before loading.
  if (typeof vars.data_url == 'string' && vars.data_url) {
    opts[resuming ? 'deferred_data_url' : 'data_url'] = normalizeSampleUrl(vars.data_url) || vars.data_url;
  }
  if (manifest.catalog) {
    opts.catalog = manifest.catalog;
  }
  opts.display_all = vars['display-all'] || vars.a || !!manifest.display_all;
  opts.quick_view = vars['quick-view'] || vars.q || !!manifest.quick_view;
  opts.target = vars.target || manifest.target || null;
  opts.name = vars.name || manifest.name || null;
  return opts;
}

function getInitialConsoleCommands() {
  return getManifest().commands || '';
}

var startEditing = function() {
  var dataLoaded = false,
      manifest = getManifest(),
      importOpts = getImportOpts(manifest),
      gui = new GuiInstance('body');

  if (manifest.blurb) {
    El('#splash-screen-blurb').text(manifest.blurb);
  }

  new AlertControl(gui);
  new RepairControl(gui);
  new SimplifyControl(gui);
  var importControl = new ImportControl(gui, importOpts);
  new ExportControl(gui);
  new LayerControl(gui);
  gui.console = new Console(gui);
  new DatavizSampleControl(gui, importControl);

  startEditing = function() {};

  window.addEventListener('beforeunload', function(e) {
    // don't prompt if there are no datasets (this means the last layer was deleted,
    // hitting the 'cancel' button would leave the interface in a bad state)
    // dataviz.jp preview: work can't be exported anyway, and leaving for sign-up
    // keeps the session (restored after sign-up), so don't prompt
    if (gui.session.unsavedChanges() && !gui.model.isEmpty() && !isPreview()) {
      e.returnValue = 'There are unsaved changes.';
      e.preventDefault();
    }
  });

  window.addEventListener('unload', function(e) {
    if (window.location.hostname == 'localhost') {
      // send termination signal for mapshaper-gui
      var req = new XMLHttpRequest();
      req.open('GET', '/close');
      req.send();
    }
  });

  // Initial display configuration
  gui.model.on('select', function() {
    if (dataLoaded) return;
    dataLoaded = true;
    El('#mode-buttons').show();
    if (importOpts.display_all) {
      gui.model.getLayers().forEach(function(o) {
        gui.map.setLayerPinning(o, true);
      });
    }
    gui.console.runInitialCommands(getInitialConsoleCommands());

  });
};
