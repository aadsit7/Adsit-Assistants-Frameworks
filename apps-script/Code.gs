/**
 * Assistant Studio — backend (Google Apps Script)
 * Database: the "AI Projects" Google Sheet.
 *
 * Setup (one time):
 *   1. Open the AI Projects Google Sheet.
 *   2. Extensions → Apps Script. Replace the existing code with this file.
 *      (Your ANTHROPIC_API_KEY in Project Settings → Script Properties is
 *      kept — this file reads the same property.)
 *   3. Deploy → Manage deployments → Edit (pencil) → Version: New version.
 *      Editing the EXISTING deployment keeps your current /exec URL, so the
 *      frontend keeps working without any change.
 *
 * Endpoints:
 *   GET  (no params)                 → { ok, service:"ai-projects-assistant", version, actions }
 *   POST { action:"listWorkspace" }  → { ok, contract, user, sections, assistants }
 *   POST { action:"openAssistant", assistantId }
 *                                    → { ok, assistant, notes, instructions }
 *   POST { action:"addNote", assistantId, sectionKey, body, title?, tags?, meta?, noteGroupId? }
 *                                    → { ok, note, assistant, notes, instructions }
 *   POST { action:"saveInstructions", assistantId, sectionKey, role, task, outcome, knowledge, rules }
 *                                    → { ok, changed, assistant, notes, instructions }
 *   POST { action:"createAssistant", name, summary?, accentColor?, icon? }
 *                                    → { ok, assistant, assistants }
 *   POST { action:"aiAdvice", assistantId, sectionKey, trigger:"advice"|"layering" }
 *                                    → { ok, advice, model, runId, contextNoteIds, instructionId, truncated }
 *
 * Every response is JSON with ok:true, or { ok:false, error } on failure.
 *
 * Accuracy rules implemented here (they mirror the _README tab of the sheet):
 *   - Notes and instructions are never overwritten. A save appends a NEW row
 *     with version+1, sets is_current=TRUE on it and FALSE (status
 *     "superseded") on the old one. *_group_id ties versions together.
 *   - Timestamps are ISO 8601 UTC strings.
 *   - AI advice is generated ONLY from database content (the tab's saved
 *     instructions + notes) and every run is logged to ai_runs with the
 *     exact context note ids and instruction version used.
 */

var SHEET_ID = '1jNowsAcytrNcZQg3Qc9mFJ0hv-hHWqGescCh3pqfj6E';

var CONTRACT_VERSION = 2;

var TAB_USERS = 'users';
var TAB_ASSISTANTS = 'assistants';
var TAB_SECTIONS = 'sections';
var TAB_NOTES = 'notes';
var TAB_INSTRUCTIONS = 'instructions';
var TAB_AI_RUNS = 'ai_runs';

var ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
var ANTHROPIC_VERSION = '2023-06-01';
var DEFAULT_MODEL = 'claude-opus-4-8';
var MAX_TOKENS = 2500;
var RETRYABLE_STATUS = [429, 500, 502, 503, 529];
var MAX_RETRIES = 2;
var CELL_TEXT_LIMIT = 45000; // Sheets caps cells at 50k chars

var ACTIONS = ['listWorkspace', 'openAssistant', 'addNote', 'saveInstructions', 'createAssistant', 'aiAdvice'];

/* ---------- HTTP entry points ---------- */

function doGet() {
  return json_({ ok: true, service: 'ai-projects-assistant', version: CONTRACT_VERSION, actions: ACTIONS });
}

function doPost(e) {
  var body;
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return json_({ ok: false, error: 'Invalid JSON body' });
  }
  var action = body.action || '(none)';
  try {
    if (action === 'listWorkspace')    return json_(listWorkspace_());
    if (action === 'openAssistant')    return json_(openAssistant_(body));
    if (action === 'addNote')          return json_(addNote_(body));
    if (action === 'saveInstructions') return json_(saveInstructions_(body));
    if (action === 'createAssistant')  return json_(createAssistant_(body));
    if (action === 'aiAdvice')         return json_(aiAdvice_(body));
    return json_({ ok: false, error: 'Unknown action: ' + action });
  } catch (err) {
    return json_({ ok: false, error: String((err && err.message) || err) });
  }
}

/* ---------- Actions ---------- */

function listWorkspace_() {
  var ss = openDb_();
  var users = readTab_(ss, TAB_USERS);
  var user = null;
  for (var i = 0; i < users.rows.length; i++) {
    if (users.rows[i].status === 'active') { user = users.rows[i]; break; }
  }
  if (!user && users.rows.length) user = users.rows[0];

  var sections = readTab_(ss, TAB_SECTIONS).rows;
  sections.sort(function (a, b) { return Number(a.sort_order || 0) - Number(b.sort_order || 0); });

  return {
    ok: true,
    contract: CONTRACT_VERSION,
    user: user ? publicUser_(user) : null,
    sections: sections,
    assistants: listAssistants_(ss)
  };
}

function openAssistant_(body) {
  var assistantId = requireStr_(body.assistantId, 'assistantId');
  var ss = openDb_();
  return assistantPayload_(ss, assistantId);
}

function addNote_(body) {
  var assistantId = requireStr_(body.assistantId, 'assistantId');
  var sectionKey = requireStr_(body.sectionKey, 'sectionKey');
  var text = requireStr_(body.body, 'body');

  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var ss = openDb_();
    assertAssistant_(ss, assistantId);
    assertSection_(ss, sectionKey);

    var notes = readTab_(ss, TAB_NOTES);
    var now = isoNow_();
    var userId = ownerUserId_(ss);

    // Which version group does this save belong to? An explicit noteGroupId
    // wins; otherwise the tab's most recent current note is superseded
    // (matching the composer's "Saved as the next version"); an empty tab
    // starts a new group at v1.
    var target = null;
    if (body.noteGroupId) {
      target = currentRowOfGroup_(notes, assistantId, sectionKey, String(body.noteGroupId));
      if (!target) throw new Error('No current note found in group: ' + body.noteGroupId);
    } else {
      target = latestCurrentInTab_(notes, assistantId, sectionKey);
    }

    var groupId = target ? target.note_group_id : ('note_grp_' + shortId_());
    var version = target ? Number(target.version || 0) + 1 : 1;
    var noteId = 'note_' + shortId_();

    if (target) {
      updateCells_(ss, TAB_NOTES, notes, target._row, { is_current: 'FALSE', status: 'superseded' });
    }

    var note = {
      note_id: noteId,
      note_group_id: groupId,
      assistant_id: assistantId,
      section_key: sectionKey,
      version: version,
      is_current: 'TRUE',
      title: clip_(String(body.title || firstLine_(text)), 80),
      body: text,
      tags: String(body.tags || ''),
      status: 'active',
      author: body.author === 'ai' ? 'ai' : 'user',
      supersedes_note_id: target ? target.note_id : '',
      meta: metaJson_(body.meta),
      created_at: now,
      created_by: userId
    };
    appendRow_(ss, TAB_NOTES, notes.headers, note);
    touchAssistant_(ss, assistantId, now);

    var payload = assistantPayload_(ss, assistantId);
    payload.note = normalizeBoolFields_(note);
    return payload;
  } finally {
    lock.releaseLock();
  }
}

function saveInstructions_(body) {
  var assistantId = requireStr_(body.assistantId, 'assistantId');
  var sectionKey = requireStr_(body.sectionKey, 'sectionKey');

  var fields = {
    role: String(body.role || ''),
    task: String(body.task || ''),
    outcome: String(body.outcome || ''),
    knowledge_base: String(body.knowledge || ''),
    rules: String(body.rules || '')
  };

  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var ss = openDb_();
    assertAssistant_(ss, assistantId);
    assertSection_(ss, sectionKey);

    var instructions = readTab_(ss, TAB_INSTRUCTIONS);
    var current = null;
    var maxVersion = 0;
    var groupId = null;
    for (var i = 0; i < instructions.rows.length; i++) {
      var r = instructions.rows[i];
      if (r.assistant_id !== assistantId || r.section_key !== sectionKey) continue;
      if (Number(r.version || 0) > maxVersion) { maxVersion = Number(r.version || 0); groupId = r.instruction_group_id; }
      if (isTrue_(r.is_current)) current = r;
    }

    var unchanged = current &&
      current.role === fields.role && current.task === fields.task &&
      current.outcome === fields.outcome && current.knowledge_base === fields.knowledge_base &&
      current.rules === fields.rules;
    var allEmpty = !fields.role && !fields.task && !fields.outcome && !fields.knowledge_base && !fields.rules;
    if (unchanged || (allEmpty && !current)) {
      var same = assistantPayload_(ss, assistantId);
      same.changed = false;
      return same;
    }

    if (current) {
      updateCells_(ss, TAB_INSTRUCTIONS, instructions, current._row, { is_current: 'FALSE' });
    }
    var now = isoNow_();
    var row = {
      instruction_id: 'instr_' + shortId_(),
      instruction_group_id: groupId || ('instr_grp_' + assistantId + '_' + sectionKey),
      assistant_id: assistantId,
      section_key: sectionKey,
      version: maxVersion + 1,
      is_current: 'TRUE',
      role: fields.role,
      task: fields.task,
      outcome: fields.outcome,
      knowledge_base: fields.knowledge_base,
      rules: fields.rules,
      updated_at: now,
      updated_by: ownerUserId_(ss)
    };
    appendRow_(ss, TAB_INSTRUCTIONS, instructions.headers, row);
    touchAssistant_(ss, assistantId, now);

    var payload = assistantPayload_(ss, assistantId);
    payload.changed = true;
    return payload;
  } finally {
    lock.releaseLock();
  }
}

function createAssistant_(body) {
  var name = requireStr_(body.name, 'name');

  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var ss = openDb_();
    var assistants = readTab_(ss, TAB_ASSISTANTS);
    var now = isoNow_();
    var row = {
      assistant_id: 'asst_' + shortId_(),
      user_id: ownerUserId_(ss),
      name: clip_(name, 120),
      slug: slugify_(name),
      summary: String(body.summary || ''),
      accent_color: String(body.accentColor || '#007AFF'),
      icon: String(body.icon || 'spark'),
      status: 'draft',
      created_at: now,
      updated_at: now
    };
    appendRow_(ss, TAB_ASSISTANTS, assistants.headers, row);
    return { ok: true, assistant: row, assistants: listAssistants_(ss) };
  } finally {
    lock.releaseLock();
  }
}

function aiAdvice_(body) {
  var assistantId = requireStr_(body.assistantId, 'assistantId');
  var sectionKey = requireStr_(body.sectionKey, 'sectionKey');
  var trigger = body.trigger === 'layering' ? 'layering' : 'advice';

  var apiKey = PropertiesService.getScriptProperties().getProperty('ANTHROPIC_API_KEY');
  if (!apiKey) {
    throw new Error('ANTHROPIC_API_KEY is not set in this project’s Script Properties ' +
      '(Apps Script → Project Settings → Script Properties).');
  }

  var ss = openDb_();
  var assistant = assertAssistant_(ss, assistantId);
  var section = assertSection_(ss, sectionKey);

  var allNotes = readTab_(ss, TAB_NOTES).rows.filter(function (n) {
    return n.assistant_id === assistantId && n.section_key === sectionKey && n.status !== 'archived';
  });
  sortNewestFirst_(allNotes);

  var instr = null;
  var instrRows = readTab_(ss, TAB_INSTRUCTIONS).rows;
  for (var i = 0; i < instrRows.length; i++) {
    var r = instrRows[i];
    if (r.assistant_id === assistantId && r.section_key === sectionKey && isTrue_(r.is_current)) { instr = r; break; }
  }

  if (!allNotes.length) {
    throw new Error('No notes saved on the ' + (section.label || sectionKey) +
      ' tab yet — add a note first so the advice can be grounded in your database.');
  }

  var model = preferredModel_(ss);
  var prompt = buildPrompt_(assistant, section, allNotes, instr, trigger);
  var result = callAnthropic_(apiKey, model, prompt.system, prompt.user);

  var runId = 'run_' + shortId_();
  var aiRuns = readTab_(ss, TAB_AI_RUNS);
  appendRow_(ss, TAB_AI_RUNS, aiRuns.headers, {
    run_id: runId,
    assistant_id: assistantId,
    section_key: sectionKey,
    created_at: isoNow_(),
    trigger: trigger,
    model: result.model || model,
    instruction_id: instr ? instr.instruction_id : '',
    context_note_ids: prompt.noteIds.join(','),
    prompt: clip_(prompt.system + '\n\n---\n\n' + prompt.user, CELL_TEXT_LIMIT),
    response: clip_(result.text, CELL_TEXT_LIMIT),
    rating: '',
    status: 'ok'
  });

  return {
    ok: true,
    advice: result.text,
    model: result.model || model,
    runId: runId,
    contextNoteIds: prompt.noteIds,
    instructionId: instr ? instr.instruction_id : null,
    truncated: result.truncated
  };
}

/* ---------- Prompt building (database content only) ---------- */

function buildPrompt_(assistant, section, notes, instr, trigger) {
  var label = section.label || section.section_key;

  var sys = [];
  sys.push('You are ' + ((instr && instr.role) || 'a practical product advisor') +
    ' helping plan an AI assistant named "' + assistant.name + '" inside a workspace called Assistant Studio.');
  if (instr && instr.task) sys.push('Your task: ' + instr.task);
  if (instr && instr.outcome) sys.push('The outcome the user wants: ' + instr.outcome);
  if (instr && instr.knowledge_base) sys.push('You may read: ' + instr.knowledge_base);
  if (instr && instr.rules) sys.push('Rules from the user: ' + instr.rules);
  sys.push('Accuracy requirements (these override everything else): base every statement strictly on the ' +
    'notes provided in the user message. Cite the note ids you relied on, in the form [note_id]. ' +
    'If the notes do not contain enough information for part of your answer, say exactly what is ' +
    'missing instead of guessing. Never invent features, data, or decisions that are not in the notes.');

  var lines = [];
  lines.push('Assistant: ' + assistant.name + (assistant.summary ? ' — ' + assistant.summary : ''));
  lines.push('Tab: ' + label + (section.purpose ? ' — ' + section.purpose : ''));
  lines.push('');
  lines.push('Saved notes on this tab (newest first; CURRENT marks the live version):');
  var noteIds = [];
  for (var i = 0; i < notes.length; i++) {
    var n = notes[i];
    noteIds.push(n.note_id);
    lines.push('- [' + n.note_id + '] v' + n.version + (isTrue_(n.is_current) ? ' CURRENT' : ' (superseded)') +
      (n.title ? ' — ' + n.title : '') + ': ' + n.body +
      (n.tags ? ' (tags: ' + n.tags + ')' : '') +
      (n.meta && n.meta !== '{}' ? ' (meta: ' + n.meta + ')' : ''));
  }
  lines.push('');
  if (trigger === 'layering') {
    lines.push('Analyze these notes and propose a build order: the smallest base version that is useful on its own, ' +
      'then numbered layers to add one at a time. For the base and each layer, cite the supporting note ids. ' +
      'If a note’s meta contains a "layer" hint, respect it unless the notes contradict it.');
  } else {
    lines.push('Give focused, concrete advice for this tab, per your task above. ' +
      'Cite the note ids you used. Keep it brief — a few short paragraphs or a short list.');
  }

  return { system: sys.join('\n'), user: lines.join('\n'), noteIds: noteIds };
}

/* ---------- Anthropic API (key stays server-side) ---------- */

function callAnthropic_(apiKey, model, system, user) {
  var payload = {
    model: model,
    max_tokens: MAX_TOKENS,
    thinking: { type: 'adaptive' },
    system: system,
    messages: [{ role: 'user', content: user }]
  };

  var lastError = 'Anthropic request failed';
  for (var attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (attempt > 0) Utilities.sleep(1000 * Math.pow(2, attempt - 1));
    var res;
    try {
      res = UrlFetchApp.fetch(ANTHROPIC_URL, {
        method: 'post',
        contentType: 'application/json',
        headers: { 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_VERSION },
        payload: JSON.stringify(payload),
        muteHttpExceptions: true
      });
    } catch (netErr) {
      lastError = 'Network error: ' + String((netErr && netErr.message) || netErr);
      continue;
    }

    var status = res.getResponseCode();
    var text = res.getContentText();
    if (status >= 200 && status < 300) {
      var parsed = JSON.parse(text);
      if (parsed.stop_reason === 'refusal') throw new Error('Claude declined this request.');
      var out = '';
      var blocks = parsed.content || [];
      for (var i = 0; i < blocks.length; i++) {
        if (blocks[i] && blocks[i].type === 'text' && typeof blocks[i].text === 'string') out += blocks[i].text;
      }
      if (!out) throw new Error('Claude returned no text.');
      return { text: out, model: parsed.model, truncated: parsed.stop_reason === 'max_tokens' };
    }

    var msg = 'Anthropic API error (' + status + ')';
    try {
      var j = JSON.parse(text);
      if (j && j.error && j.error.message) msg = j.error.message;
    } catch (e2) {}
    lastError = msg;
    if (RETRYABLE_STATUS.indexOf(status) === -1) throw new Error(msg);
  }
  throw new Error(lastError);
}

function preferredModel_(ss) {
  try {
    var users = readTab_(ss, TAB_USERS).rows;
    for (var i = 0; i < users.length; i++) {
      if (users[i].status !== 'active') continue;
      var prefs = JSON.parse(users[i].preferences || '{}');
      if (prefs && prefs.default_model) return String(prefs.default_model);
    }
  } catch (e) {}
  return DEFAULT_MODEL;
}

/* ---------- Shared payloads ---------- */

function assistantPayload_(ss, assistantId) {
  var assistant = assertAssistant_(ss, assistantId);
  var notes = readTab_(ss, TAB_NOTES).rows.filter(function (n) { return n.assistant_id === assistantId; });
  sortNewestFirst_(notes);
  var instructions = readTab_(ss, TAB_INSTRUCTIONS).rows.filter(function (r) { return r.assistant_id === assistantId; });
  return {
    ok: true,
    assistant: assistant,
    notes: notes.map(normalizeBoolFields_),
    instructions: instructions.map(normalizeBoolFields_)
  };
}

function listAssistants_(ss) {
  var rows = readTab_(ss, TAB_ASSISTANTS).rows.filter(function (a) { return a.status !== 'archived'; });
  rows.sort(function (a, b) { return String(a.created_at).localeCompare(String(b.created_at)); });
  return rows;
}

function publicUser_(u) {
  return { user_id: u.user_id, display_name: u.display_name, locale: u.locale, timezone: u.timezone, preferences: u.preferences };
}

/* ---------- Sheet helpers ---------- */

function openDb_() {
  return SpreadsheetApp.openById(SHEET_ID);
}

function readTab_(ss, name) {
  var sheet = ss.getSheetByName(name);
  if (!sheet) throw new Error('Tab not found in the AI Projects sheet: ' + name);
  var values = sheet.getDataRange().getValues();
  if (!values.length) throw new Error('Tab has no header row: ' + name);
  var headers = values[0].map(function (h) { return String(h).trim(); });
  var rows = [];
  for (var i = 1; i < values.length; i++) {
    var raw = values[i];
    var empty = true;
    var obj = { _row: i + 1 };
    for (var c = 0; c < headers.length; c++) {
      if (!headers[c]) continue;
      var v = raw[c];
      if (v instanceof Date) v = v.toISOString().replace(/\.\d{3}Z$/, 'Z');
      if (v !== '' && v !== null && v !== undefined) empty = false;
      obj[headers[c]] = typeof v === 'boolean' ? (v ? 'TRUE' : 'FALSE') : String(v === null || v === undefined ? '' : v);
    }
    if (!empty) rows.push(obj);
  }
  return { sheet: sheet, headers: headers, rows: rows };
}

function appendRow_(ss, name, headers, obj) {
  var sheet = ss.getSheetByName(name);
  var row = headers.map(function (h) { return obj[h] !== undefined ? obj[h] : ''; });
  sheet.appendRow(row);
}

function updateCells_(ss, name, tab, rowNumber, patch) {
  var sheet = tab.sheet || ss.getSheetByName(name);
  for (var key in patch) {
    var col = tab.headers.indexOf(key);
    if (col === -1) throw new Error('Column not found on ' + name + ': ' + key);
    sheet.getRange(rowNumber, col + 1).setValue(patch[key]);
  }
}

function touchAssistant_(ss, assistantId, iso) {
  var tab = readTab_(ss, TAB_ASSISTANTS);
  for (var i = 0; i < tab.rows.length; i++) {
    if (tab.rows[i].assistant_id === assistantId) {
      updateCells_(ss, TAB_ASSISTANTS, tab, tab.rows[i]._row, { updated_at: iso });
      return;
    }
  }
}

function assertAssistant_(ss, assistantId) {
  var rows = readTab_(ss, TAB_ASSISTANTS).rows;
  for (var i = 0; i < rows.length; i++) {
    if (rows[i].assistant_id === assistantId) return rows[i];
  }
  throw new Error('Assistant not found: ' + assistantId);
}

function assertSection_(ss, sectionKey) {
  var rows = readTab_(ss, TAB_SECTIONS).rows;
  for (var i = 0; i < rows.length; i++) {
    if (rows[i].section_key === sectionKey) return rows[i];
  }
  throw new Error('Unknown section: ' + sectionKey);
}

function ownerUserId_(ss) {
  var rows = readTab_(ss, TAB_USERS).rows;
  for (var i = 0; i < rows.length; i++) {
    if (rows[i].status === 'active') return rows[i].user_id;
  }
  return rows.length ? rows[0].user_id : '';
}

function currentRowOfGroup_(notesTab, assistantId, sectionKey, groupId) {
  for (var i = 0; i < notesTab.rows.length; i++) {
    var n = notesTab.rows[i];
    if (n.assistant_id === assistantId && n.section_key === sectionKey &&
        n.note_group_id === groupId && isTrue_(n.is_current)) return n;
  }
  return null;
}

function latestCurrentInTab_(notesTab, assistantId, sectionKey) {
  var best = null;
  for (var i = 0; i < notesTab.rows.length; i++) {
    var n = notesTab.rows[i];
    if (n.assistant_id !== assistantId || n.section_key !== sectionKey) continue;
    if (!isTrue_(n.is_current) || n.status === 'archived') continue;
    if (!best || String(n.created_at) > String(best.created_at)) best = n;
  }
  return best;
}

/* ---------- Small utilities ---------- */

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function isTrue_(v) {
  return v === true || String(v).toUpperCase() === 'TRUE';
}

function normalizeBoolFields_(row) {
  var copy = {};
  for (var k in row) {
    if (k === '_row') continue;
    copy[k] = row[k];
  }
  if ('is_current' in copy) copy.is_current = isTrue_(copy.is_current);
  return copy;
}

function sortNewestFirst_(rows) {
  rows.sort(function (a, b) { return String(b.created_at).localeCompare(String(a.created_at)); });
}

function isoNow_() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function shortId_() {
  return Utilities.getUuid().replace(/-/g, '').slice(0, 12);
}

function slugify_(s) {
  return String(s).toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
}

function clip_(s, n) {
  s = String(s);
  return s.length > n ? s.slice(0, n) : s;
}

function firstLine_(s) {
  return String(s).split('\n')[0].trim();
}

function metaJson_(meta) {
  if (meta === undefined || meta === null || meta === '') return '{}';
  if (typeof meta === 'string') {
    try { JSON.parse(meta); return meta; } catch (e) { return '{}'; }
  }
  try { return JSON.stringify(meta); } catch (e) { return '{}'; }
}

function requireStr_(v, name) {
  var s = String(v === undefined || v === null ? '' : v).trim();
  if (!s) throw new Error('Missing required field: ' + name);
  return s;
}
