// Glue between the mapshaper web UI and the dataviz.jp preview mode
// (window.DatavizTrialGate / window.DatavizAccess, defined by dataviz-auth-client.js).
//
// Signed-out visitors on a preview-enabled host can try mapshaper with catalog samples.
// Loading their own data and exporting are stopped by the gate, which shows a sign-up dialog.
// Members (and pages where the auth client failed to load) are not affected: when the gate
// allows an action, the action runs synchronously, so user-gesture APIs such as
// showSaveFilePicker() keep working.
//
// This module has no imports, so the pure helpers can be unit tested in node.

export var PREVIEW_TOOL_ID = 'mapshaper';
export var RESUME_STATE_VERSION = 1;
export var RESUME_STATE_MAX_BYTES = 100 * 1024;
var MAX_RESUME_COMMANDS = 500;
var MAX_COMMAND_LENGTH = 20000;
var MAX_SAMPLES = 20;

// Commands that are never replayed after sign-up (they read or write files)
var NON_REPLAYABLE_COMMANDS = ['i', 'o', 'include', 'require', 'external'];

function getWindow() {
  return typeof window != 'undefined' ? window : null;
}

export function getTrialGate() {
  var win = getWindow();
  var gate = win && win.DatavizTrialGate;
  return gate && typeof gate.guard == 'function' ? gate : null;
}

function getAccess() {
  var win = getWindow();
  return win && win.DatavizAccess || null;
}

export function isPreview() {
  var gate = getTrialGate();
  try {
    return !!(gate && typeof gate.isPreview == 'function' && gate.isPreview());
  } catch (e) {
    return false;
  }
}

// Runs @run if the gate allows @action; otherwise calls @onBlocked (optional).
// When allowed without waiting (members, no auth client), @run is called synchronously
// and its return value is returned.
// While the access state is still pending, the gate may decide later; in that case
// a Promise is returned.
export function gated(action, run, onBlocked) {
  var gate = getTrialGate();
  if (!gate) return run();
  var ran = false;
  var result;
  var retn = gate.guard(action, function() {
    ran = true;
    result = run();
    return result;
  })();
  if (ran) return result;
  if (retn && typeof retn.then == 'function') {
    return retn.then(function(val) {
      if (!ran && onBlocked) onBlocked();
      return val;
    });
  }
  if (onBlocked) onBlocked();
  return undefined;
}

// Resolves to true if @action may continue (always true without the auth client)
export function requireAction(action) {
  var gate = getTrialGate();
  if (!gate || typeof gate.require != 'function') return Promise.resolve(true);
  return Promise.resolve(gate.require(action)).then(function(ok) { return !!ok; }, function() { return false; });
}

// Returns a normalized URL if @url points to the sample data area (see
// DatavizAccess.normalizeSampleDataUrl), else null.
// Without the auth client, returns null (callers then fall back to requireAction(),
// which allows everything).
export function normalizeSampleUrl(url) {
  var access = getAccess();
  if (!access || typeof access.normalizeSampleDataUrl != 'function') return null;
  try {
    return access.normalizeSampleDataUrl(url) || null;
  } catch (e) {
    return null;
  }
}

// Gate action for files written by the export dialog or the console (-o, -info save-to, ...)
export function getExportAction(files) {
  var names = (files || []).map(function(f) { return f && f.filename || ''; });
  var allSvg = names.length > 0 && names.every(function(name) { return /\.svg$/i.test(name); });
  return allSvg ? 'export_image' : 'export_data';
}

export function getExportActionForFormat(format) {
  return String(format || '').toLowerCase() == 'svg' ? 'export_image' : 'export_data';
}

export function configureTrialGate(opts) {
  var gate = getTrialGate();
  if (!gate || typeof gate.configure != 'function') return false;
  gate.configure(opts);
  return true;
}

// File name for a sample URL, e.g. https://app.dataviz.jp/data/geo/japan.topojson -> japan.topojson
export function getSampleFileName(url) {
  var path;
  try {
    path = new URL(url).pathname;
  } catch (e) {
    return null;
  }
  var name = path.split('/').pop() || '';
  try {
    name = decodeURIComponent(name);
  } catch (e) {
    // keep encoded name
  }
  // keep the name usable as a console token and as a file name
  name = name.replace(/[\s'"\\/]+/g, '_');
  return name || null;
}

// ---- Command replay (restore after sign-up) ----

// Split a command string into raw tokens; quoted strings are kept intact (with quotes),
// so that e.g. -each 'x = "-o"' is not mistaken for an -o command.
export function splitRawTokens(str) {
  var rxp = /(?:[^'"\s]+|'(?:\\'|[^'])*?'|"(?:\\"|[^"])*?")+/g;
  return String(str || '').match(rxp) || [];
}

function getCommandName(token) {
  var match = /^-([a-z][a-z0-9-]*)$/i.exec(token);
  return match ? match[1].toLowerCase() : null;
}

// Removes the parts of a console command string that must not be replayed:
// -o (and other file commands) and any command with a save-to= option.
// Returns the remaining command string ('' if nothing is left).
export function filterReplayCommand(str) {
  var tokens = splitRawTokens(str);
  var segments = [];
  var current = null;
  tokens.forEach(function(token) {
    if (getCommandName(token) || !current) {
      current = [];
      segments.push(current);
    }
    current.push(token);
  });
  return segments.filter(function(seg) {
    var name = getCommandName(seg[0]);
    if (!name) return false; // tokens before the first command
    if (NON_REPLAYABLE_COMMANDS.includes(name)) return false;
    return !seg.some(function(token) { return /^save-to=/i.test(token); });
  }).map(function(seg) {
    return seg.join(' ');
  }).join(' ');
}

// Returns the sample name of an "-i <name>" history entry, or null
export function findImportedSample(cmd, samples) {
  var names = Object.keys(samples || {});
  for (var i=0; i<names.length; i++) {
    var prefix = '-i ' + names[i];
    if (cmd == prefix || cmd.indexOf(prefix + ' ') === 0) return names[i];
  }
  return null;
}

// Converts history entries into a replay plan:
// [{type: 'sample', name}, {type: 'commands', str}]
export function getReplaySteps(commands, samples) {
  var steps = [];
  (commands || []).forEach(function(cmd) {
    var name;
    if (/^-i(\s|$)/.test(cmd)) {
      name = findImportedSample(cmd, samples);
      if (name) steps.push({type: 'sample', name: name});
      return;
    }
    var str = filterReplayCommand(cmd);
    if (str) steps.push({type: 'commands', str: str});
  });
  return steps;
}

function utf8Length(str) {
  if (typeof TextEncoder == 'function') return new TextEncoder().encode(str).length;
  return unescape(encodeURIComponent(str)).length;
}

function cleanString(val, maxLen) {
  return typeof val == 'string' && val.length <= maxLen ? val : '';
}

// @samples {<name>: {catalogId, url, source, sourceUrl}}
// @commands array of session history entries
export function buildResumeState(samples, commands, maxBytes) {
  var state = {
    v: RESUME_STATE_VERSION,
    samples: Object.assign({}, samples || {}),
    commands: (commands || []).slice()
  };
  if (state.commands.length > MAX_RESUME_COMMANDS) {
    state.commands = state.commands.filter(function(cmd) { return /^-i(\s|$)/.test(cmd); });
  }
  maxBytes = maxBytes || RESUME_STATE_MAX_BYTES;
  // Too large: dropping some commands would replay a different sequence, so keep
  // only the sample imports (and then nothing but the sample list).
  if (utf8Length(JSON.stringify(state)) > maxBytes) {
    state.commands = state.commands.filter(function(cmd) { return /^-i(\s|$)/.test(cmd); });
  }
  if (utf8Length(JSON.stringify(state)) > maxBytes) {
    state.commands = [];
  }
  return state;
}

// Validates a state read back from localStorage (untrusted).
// @normalizeUrl function(url) -> normalized sample URL or null
// Returns {samples, commands} or null
export function parseResumeState(state, normalizeUrl) {
  if (!state || typeof state != 'object' || state.v !== RESUME_STATE_VERSION) return null;
  if (!state.samples || typeof state.samples != 'object' || Array.isArray(state.samples)) return null;
  var samples = {};
  var count = 0;
  Object.keys(state.samples).forEach(function(name) {
    var o = state.samples[name];
    if (count >= MAX_SAMPLES || !o || typeof o != 'object') return;
    if (!/^[^\s'"\\/]{1,200}$/.test(name)) return;
    var url = typeof o.url == 'string' ? normalizeUrl(o.url) : null;
    if (!url || getSampleFileName(url) === null) return;
    samples[name] = {
      catalogId: /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(o.catalogId || '') ? o.catalogId : null,
      url: url,
      source: cleanString(o.source, 500),
      sourceUrl: cleanString(o.sourceUrl, 2000)
    };
    count++;
  });
  if (count === 0) return null;
  var commands = Array.isArray(state.commands) ? state.commands : [];
  commands = commands.filter(function(cmd) {
    return typeof cmd == 'string' && cmd.length > 0 && cmd.length <= MAX_COMMAND_LENGTH;
  }).slice(0, MAX_RESUME_COMMANDS);
  return {samples: samples, commands: commands};
}

// Returns an https URL string (for a credit link), or null
export function safeHttpsUrl(str) {
  if (typeof str != 'string' || !str) return null;
  try {
    var url = new URL(str);
    return url.protocol == 'https:' && !url.username && !url.password ? url.href : null;
  } catch (e) {
    return null;
  }
}
