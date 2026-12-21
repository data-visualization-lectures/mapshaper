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
export var RESUME_STATE_VERSION = 2;
export var RESUME_STATE_MAX_BYTES = 100 * 1024;
var MAX_RESUME_COMMANDS = 500;
var MAX_COMMAND_LENGTH = 20000;
var MAX_SAMPLES = 20;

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

// dataviz.jp preview: URLs in the sample data area are allowed (and normalized);
// reading any other URL is "your own data" and requires sign-up (gate import_url).
// Without the auth client, or for members, everything is allowed.
// @items [{url, ...}] (url is replaced by the normalized URL for sample URLs)
// Resolves to the items that may be downloaded.
export async function checkDownloadItems(items) {
  var others = items.filter(function(item) {
    var url = normalizeSampleUrl(item.url);
    if (url) item.url = url;
    return !url;
  });
  if (others.length === 0 || await requireAction('import_url')) return items;
  return items.filter(function(item) {
    return !others.includes(item);
  });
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
//
// Which commands are replayed is decided from the commands as the console parses them
// (internal.parseConsoleCommands(), passed in as @parser), not from the raw text, so that
// quoting tricks ('-o', --o, -info 'save-to=x', save-to =x, ...) are handled the same way
// the console handles them.

// Commands that are never replayed: they read files (i, include, require, external),
// write files (o) or build and run other commands (run).
var NON_REPLAYABLE_COMMANDS = ['i', 'o', 'include', 'require', 'external', 'run'];
var COMMAND_TOKEN_RXP = /^--?[a-z][\w-]*$/i; // same as the command parser

function hasOwn(obj, key) {
  return !!obj && Object.prototype.hasOwnProperty.call(obj, key);
}

// @cmd a parsed command {name, options}
// Returns false for commands that read or write files when they run:
//   -o, -info save-to=, -classify key (writes an SVG key; see mapshaper-key.mjs),
//   any other command with a save-to option, and the commands listed above.
export function isReplayableCommand(cmd) {
  if (!cmd || typeof cmd.name != 'string') return false;
  var name = cmd.name.toLowerCase();
  var opts = cmd.options || {};
  if (NON_REPLAYABLE_COMMANDS.includes(name)) return false;
  if (hasOwn(opts, 'save_to')) return false;
  if (name == 'classify' && Object.keys(opts).some(function(key) {
    return key == 'key' || key.indexOf('key_') === 0;
  })) return false;
  return true;
}

// @cmd a parsed command {name, options}
// true if the command adds data typed into the console (preview: gate import_paste)
export function isInlineDataCommand(cmd) {
  var opts = cmd && cmd.options || {};
  var name = cmd && typeof cmd.name == 'string' ? cmd.name.toLowerCase() : '';
  if (name == 'add-shape') return true; // geojson=, coordinates= (and nothing else to do)
  if (name == 'shape') return hasOwn(opts, 'coordinates') || hasOwn(opts, 'offsets');
  return false;
}

// Split a command string into raw tokens; quoted strings are kept intact (with quotes).
// Same token boundaries as splitShellTokens() in mapshaper-option-parsing-utils.mjs.
export function splitRawTokens(str) {
  var rxp = /(?:[^'"\s]+|'(?:\\'|[^'])*?'|"(?:\\"|[^"])*?")+/g;
  return String(str || '').match(rxp) || [];
}

function unquote(token) {
  var first = token.charAt(0);
  if (token.length >= 2 && (first == '"' || first == "'") && token.charAt(token.length - 1) == first) {
    return token.slice(1, -1);
  }
  return token;
}

// Raw text of each command in @str (tokens before the first command are dropped).
// Only used to cut a string into pieces: every piece is checked by the real parser.
function splitCommandSegments(str) {
  var segments = [];
  var current = null;
  splitRawTokens(str).forEach(function(token) {
    if (COMMAND_TOKEN_RXP.test(unquote(token))) {
      current = [];
      segments.push(current);
    }
    if (current) current.push(token);
  });
  return segments.map(function(seg) { return seg.join(' '); });
}

function tryParse(parser, str) {
  try {
    return parser.parseConsoleCommands(str);
  } catch (e) {
    return null;
  }
}

// Removes the commands in a console history entry that must not be replayed.
// @parser {parseConsoleCommands, standardizeConsoleCommands} (mapshaper's internal object)
// Returns the remaining command string ('' if nothing is left).
export function filterReplayCommand(str, parser) {
  str = parser.standardizeConsoleCommands(String(str || ''));
  var commands = tryParse(parser, str);
  if (commands && commands.every(isReplayableCommand)) {
    return commands.length > 0 ? str : '';
  }
  // keep the pieces that parse as one replayable command each
  var kept = splitCommandSegments(str).filter(function(seg) {
    var parsed = tryParse(parser, seg);
    return !!parsed && parsed.length == 1 && isReplayableCommand(parsed[0]);
  });
  var out = kept.join(' ');
  if (!out) return '';
  // check the result as a whole (the pieces must still be the same commands)
  commands = tryParse(parser, out);
  if (!commands || commands.length != kept.length || !commands.every(isReplayableCommand)) {
    return '';
  }
  return out;
}

function isImportEntry(cmd) {
  return /^-i(\s|$)/.test(cmd);
}

// Converts history entries into a replay plan:
// [{type: 'sample', sample: <index>}, {type: 'commands', str}]
// @loads [{sample: <index>, entries: ['-i <name> ...', ...]}] -- the history entries that each
//    sample import added, in import order (a zip file can add several entries with names
//    that differ from the URL's file name)
// @parser see filterReplayCommand()
export function getReplaySteps(commands, loads, parser) {
  var steps = [];
  var nextLoad = 0;
  commands = commands || [];
  loads = loads || [];
  for (var i=0; i<commands.length; i++) {
    var cmd = commands[i];
    if (isImportEntry(cmd)) {
      var k = findLoad(loads, nextLoad, cmd);
      if (k > -1) {
        var entries = loads[k].entries;
        steps.push({type: 'sample', sample: loads[k].sample});
        nextLoad = k + 1;
        // skip the other entries added by the same import (e.g. more files in a zip)
        for (var j=1; j<entries.length && commands[i+1] === entries[j]; j++) i++;
      }
      // other imports (not samples) can't be replayed
      continue;
    }
    var str = filterReplayCommand(cmd, parser);
    if (str) steps.push({type: 'commands', str: str});
  }
  return steps;
}

function findLoad(loads, start, cmd) {
  for (var k=start; k<loads.length; k++) {
    if (loads[k].entries[0] === cmd) return k;
  }
  return -1;
}

function utf8Length(str) {
  if (typeof TextEncoder == 'function') return new TextEncoder().encode(str).length;
  return unescape(encodeURIComponent(str)).length;
}

function cleanString(val, maxLen) {
  return typeof val == 'string' && val.length <= maxLen ? val : '';
}

var MAX_LOADS = 50;
var MAX_LOAD_ENTRIES = 20;
var MAX_ENTRY_LENGTH = 1000;

// @samples [{catalogId, url, source, sourceUrl}]
// @loads [{sample: <index in samples>, entries: [<history entry>, ...]}]
// @commands array of session history entries
export function buildResumeState(samples, loads, commands, maxBytes) {
  var state = {
    v: RESUME_STATE_VERSION,
    samples: (samples || []).slice(0, MAX_SAMPLES).map(function(o) {
      return {catalogId: o.catalogId || null, url: o.url, source: o.source || '', sourceUrl: o.sourceUrl || ''};
    }),
    loads: (loads || []).slice(-MAX_LOADS).map(function(o) {
      return {sample: o.sample, entries: o.entries.slice(0, MAX_LOAD_ENTRIES)};
    }),
    commands: (commands || []).slice()
  };
  if (state.commands.length > MAX_RESUME_COMMANDS) {
    state.commands = state.commands.filter(isImportEntry);
  }
  maxBytes = maxBytes || RESUME_STATE_MAX_BYTES;
  // Too large: dropping some commands would replay a different sequence, so keep
  // only the sample imports (and then nothing but the sample list).
  if (utf8Length(JSON.stringify(state)) > maxBytes) {
    state.commands = state.commands.filter(isImportEntry);
  }
  if (utf8Length(JSON.stringify(state)) > maxBytes) {
    state.commands = [];
    state.loads = [];
  }
  return state;
}

// Validates a state read back from localStorage (untrusted).
// @normalizeUrl function(url) -> normalized sample URL or null
// Returns {samples, loads, commands} or null. Invalid samples are kept as null
// (so that the indexes in loads stay valid).
export function parseResumeState(state, normalizeUrl) {
  if (!state || typeof state != 'object' || state.v !== RESUME_STATE_VERSION) return null;
  if (!Array.isArray(state.samples)) return null;
  var count = 0;
  var samples = state.samples.slice(0, MAX_SAMPLES).map(function(o) {
    if (!o || typeof o != 'object') return null;
    var url = typeof o.url == 'string' ? normalizeUrl(o.url) : null;
    if (!url || getSampleFileName(url) === null) return null;
    count++;
    return {
      catalogId: typeof o.catalogId == 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(o.catalogId) ? o.catalogId : null,
      url: url,
      source: cleanString(o.source, 500),
      sourceUrl: cleanString(o.sourceUrl, 2000)
    };
  });
  if (count === 0) return null;
  var loads = (Array.isArray(state.loads) ? state.loads : []).slice(0, MAX_LOADS).filter(function(o) {
    return !!o && typeof o == 'object' && Number.isInteger(o.sample) && o.sample >= 0 &&
      o.sample < samples.length && samples[o.sample] !== null &&
      Array.isArray(o.entries) && o.entries.length > 0 && o.entries.length <= MAX_LOAD_ENTRIES &&
      o.entries.every(function(cmd) {
        return typeof cmd == 'string' && cmd.length <= MAX_ENTRY_LENGTH && isImportEntry(cmd);
      });
  }).map(function(o) {
    return {sample: o.sample, entries: o.entries.slice()};
  });
  var commands = Array.isArray(state.commands) ? state.commands : [];
  commands = commands.filter(function(cmd) {
    return typeof cmd == 'string' && cmd.length > 0 && cmd.length <= MAX_COMMAND_LENGTH;
  }).slice(0, MAX_RESUME_COMMANDS);
  return {samples: samples, loads: loads, commands: commands};
}

// Plan for restoring a parsed state: the replay steps, or (when the history has no
// sample imports that can be matched, e.g. dropped because the state was too large)
// just the sample loads.
export function getRestoreSteps(state, parser) {
  var steps = getReplaySteps(state.commands, state.loads, parser);
  if (steps.some(function(step) { return step.type == 'sample'; })) return steps;
  var order = state.loads.length > 0 ?
    state.loads.map(function(o) { return o.sample; }) :
    state.samples.map(function(o, i) { return o ? i : -1; }).filter(function(i) { return i > -1; });
  return order.map(function(i) { return {type: 'sample', sample: i}; });
}

// ---- File output while replaying ----

var replaying = 0;

// Commands replayed after sign-up must not write files (in addition to the command filter
// above): while replaying, file output is skipped without an error.
export function setReplaying(on) {
  replaying = Math.max(0, replaying + (on ? 1 : -1));
}

export function isReplaying() {
  return replaying > 0;
}

// Used by WriteFilesProxy (gui-proxy.mjs) for all file output.
// @write function() writes the files and calls @done
// @done function(err) -- called without an error when the output is skipped
//   (replaying) or stopped by the gate (the sign-up dialog is already shown)
export function guardFileOutput(files, write, done) {
  if (isReplaying()) {
    done();
    return;
  }
  gated(getExportAction(files), write, function() {
    done();
  });
}

// ---- Files in the page URL when returning from sign-up ----

export var DEFERRED_IMPORT_TIMEOUT = 20000;

// Decides what to do with the ?files= / ?data_url= files of a page opened with dvz_resume
// (they are held at startup, because the session may be restored from the saved state).
// @o.gate        the auth client is present
// @o.event       detail of the dataviz-trial-resume event, if received
// @o.restoring   restoreState() has been called (the event follows when it finishes)
// @o.preview     the access state is preview (the resume only runs for members)
// @o.resumeInUrl dvz_resume is still in the page URL (the auth client removes it when done)
// @o.elapsed     ms since startup
// Returns 'wait' | 'load' | 'discard' | 'sample' (load the catalog sample, then the
// files if the sample could not be loaded)
export function getDeferredImportDecision(o) {
  if (!o.gate) return 'load';
  if (o.event) {
    if (o.event.restored == 'full') return 'discard';
    if (o.event.restored == 'sample_only' && o.event.sampleId) return 'sample';
    return 'load';
  }
  if (o.restoring) return 'wait';
  if (o.preview) return 'load';
  // the auth client removed dvz_resume without restoring anything (no event)
  if (!o.resumeInUrl) return 'load';
  if (o.elapsed >= (o.timeout || DEFERRED_IMPORT_TIMEOUT)) return 'load';
  return 'wait';
}

// ---- Catalog ----

// Same order as the sample picker: ?lang= / /en path, locale cookie, browser language,
// <html lang>
export function getSampleLocale(win) {
  win = win || getWindow();
  if (!win) return 'ja';
  try {
    var url = new URL(win.location.href);
    var lang = (url.searchParams.get('lang') || '').toLowerCase();
    if (lang == 'ja' || lang == 'en') return lang;
    if (url.pathname == '/en' || url.pathname.indexOf('/en/') === 0) return 'en';
  } catch (e) {
    // ignore
  }
  try {
    var cookie = String(win.document && win.document.cookie || '').split(';').map(function(c) {
      return c.trim();
    }).find(function(c) { return c.indexOf('locale=') === 0; });
    if (cookie) {
      var value = decodeURIComponent(cookie.slice(7)).toLowerCase();
      if (value == 'ja' || value == 'en') return value;
    }
  } catch (e) {
    // ignore
  }
  var nav = win.navigator || {};
  var navLang = String(nav.language || nav.userLanguage || '').toLowerCase();
  if (navLang) return navLang.indexOf('ja') === 0 ? 'ja' : 'en';
  var htmlLang = String(win.document && win.document.documentElement && win.document.documentElement.lang || '').toLowerCase();
  return htmlLang.indexOf('en') === 0 ? 'en' : 'ja';
}

// File URL of a catalog entry, chosen like the sample picker does
// (fileUrlEn for English, a variant's URL when the entry has variants).
// @selectedUrl  URL of the sample loaded before sign-up, if known (selects the variant)
// @normalize    function(url) -> normalized sample URL or null
export function pickCatalogFileUrl(entry, locale, selectedUrl, normalize) {
  if (!entry || typeof entry != 'object') return null;
  var variants = Array.isArray(entry.variants) ? entry.variants.filter(function(v) {
    return v && typeof v == 'object';
  }) : [];
  var item = null;
  if (variants.length > 0 && selectedUrl) {
    item = variants.find(function(v) {
      return [v.fileUrl, v.fileUrlEn].some(function(url) {
        return typeof url == 'string' && normalize(url) === selectedUrl;
      });
    }) || null;
  }
  if (!item) {
    item = typeof entry.fileUrl == 'string' && entry.fileUrl || variants.length === 0 ? entry : variants[0];
  }
  var url = locale == 'en' && typeof item.fileUrlEn == 'string' && item.fileUrlEn ? item.fileUrlEn : item.fileUrl;
  return typeof url == 'string' && url ? url : null;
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
