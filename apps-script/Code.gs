/**
 * Assistant Studio — backend (Google Apps Script)
 * Database: the "AI Projects" Google Sheet.
 *
 * Setup (one time):
 *   1. Open the AI Projects Google Sheet.
 *   2. Extensions → Apps Script. Replace the existing code with this file.
 *      To connect Anthropic access, either paste your key once into
 *      ANTHROPIC_API_KEY just below — it is saved into Script Properties
 *      automatically and remembered from then on — or keep using a key
 *      already set in Project Settings → Script Properties (it is kept;
 *      this file reads the same property).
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
 *   POST { action:"openChat", chatId }
 *                                    → { ok, chat, messages }
 *   POST { action:"chatMessage", assistantId, chatId?, message, roleAssistantId? }
 *                                    → { ok, chat, messages, chats, model, truncated }
 *                                      (no chatId starts a new chat, titled from the first message;
 *                                       roleAssistantId lets a DIFFERENT assistant answer inside the
 *                                       same chat — the reply is grounded in that role's saved notes
 *                                       and its message row stores that assistant_id, so the thread
 *                                       always shows who answered. Omitted → the chat's own assistant
 *                                       answers, exactly as before.)
 *   POST { action:"archiveChat", chatId }
 *                                    → { ok, chats }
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
 *   - Chats are stored the same way: every message (user and assistant) is a
 *     row in chat_messages, appended in order, and every conversation is a
 *     row in chats. The chats/chat_messages tabs are created automatically
 *     with the right headers the first time they are needed.
 *   - A chat can include replies from more than one assistant ("role"). The
 *     chat row keeps the assistant that started the conversation — that is
 *     whose history it appears in — while each chat_messages row stores the
 *     assistant_id of the role that was answering when it was written.
 */

var SHEET_ID = '1jNowsAcytrNcZQg3Qc9mFJ0hv-hHWqGescCh3pqfj6E';

/* Anthropic access — set once, remembered automatically.
 * Paste your key between the quotes and it is saved into this project's
 * Script Properties on the next request, then reused on every open after
 * that — no need to enter it in Project Settings, and future pastes of a
 * fresh Code.gs (with this left blank) keep using the saved key. Once it
 * has run, you may blank the paste again; the saved copy stays.
 * Leave blank to keep using a key already saved in Script Properties.
 */
var ANTHROPIC_API_KEY = '';

var CONTRACT_VERSION = 4;

var TAB_USERS = 'users';
var TAB_ASSISTANTS = 'assistants';
var TAB_SECTIONS = 'sections';
var TAB_NOTES = 'notes';
var TAB_INSTRUCTIONS = 'instructions';
var TAB_AI_RUNS = 'ai_runs';
var TAB_CHATS = 'chats';
var TAB_CHAT_MESSAGES = 'chat_messages';

// Headers used when the chat tabs are created for the first time.
var CHATS_HEADERS = ['chat_id', 'assistant_id', 'title', 'status', 'message_count', 'created_at', 'updated_at', 'created_by'];
var CHAT_MESSAGES_HEADERS = ['message_id', 'chat_id', 'assistant_id', 'role', 'content', 'model', 'created_at', 'created_by'];

var CHAT_TITLE_LIMIT = 60;
var CHAT_CONTEXT_MAX_MESSAGES = 30;    // prior messages sent back to Claude
var CHAT_CONTEXT_MAX_CHARS = 24000;
var CHAT_NOTE_CLIP = 1200;             // per-note cap inside the chat system prompt
var CHAT_NOTES_MAX_CHARS = 20000;

var ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
var ANTHROPIC_VERSION = '2023-06-01';
var DEFAULT_MODEL = 'claude-opus-4-8';
var MAX_TOKENS = 2500;
var RETRYABLE_STATUS = [429, 500, 502, 503, 529];
var MAX_RETRIES = 2;
var CELL_TEXT_LIMIT = 45000; // Sheets caps cells at 50k chars

var ACTIONS = ['listWorkspace', 'openAssistant', 'addNote', 'saveInstructions', 'createAssistant', 'aiAdvice', 'openChat', 'chatMessage', 'archiveChat'];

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
    if (action === 'openChat')         return json_(openChat_(body));
    if (action === 'chatMessage')      return json_(chatMessage_(body));
    if (action === 'archiveChat')      return json_(archiveChat_(body));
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

  var apiKey = getAnthropicKey_();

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
  var result = callAnthropic_(apiKey, model, prompt.system, [{ role: 'user', content: prompt.user }]);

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

/* ---------- Chat (persistent conversations) ----------
 * chats:          one row per conversation (chat_id, assistant_id, title, …).
 * chat_messages:  one row per message, appended in order — sheet order IS the
 *                 conversation order, and rows are never edited or deleted.
 * Archiving a chat only flips its status; nothing is erased.
 */

function openChat_(body) {
  var chatId = requireStr_(body.chatId, 'chatId');
  var ss = openDb_();
  var chat = findChat_(ss, chatId);
  return { ok: true, chat: normalizeBoolFields_(chat), messages: chatMessagesFor_(ss, chatId) };
}

function chatMessage_(body) {
  var assistantId = requireStr_(body.assistantId, 'assistantId');
  var message = requireStr_(body.message, 'message');
  var chatId = body.chatId ? String(body.chatId).trim() : '';
  // The role that answers this message. Defaults to the chat's own assistant,
  // so frontends that never send roleAssistantId behave exactly as before.
  var roleId = body.roleAssistantId ? String(body.roleAssistantId).trim() : assistantId;

  var apiKey = getAnthropicKey_();

  var ss = openDb_();
  var assistantRows = readTab_(ss, TAB_ASSISTANTS).rows;
  var assistant = null;      // owns the chat (whose history it lives in)
  var roleAssistant = null;  // answers this message
  var namesById = {};
  for (var r = 0; r < assistantRows.length; r++) {
    namesById[assistantRows[r].assistant_id] = assistantRows[r].name;
    if (assistantRows[r].assistant_id === assistantId) assistant = assistantRows[r];
    if (assistantRows[r].assistant_id === roleId) roleAssistant = assistantRows[r];
  }
  if (!assistant) throw new Error('Assistant not found: ' + assistantId);
  if (!roleAssistant) throw new Error('Assistant not found: ' + roleId);
  if (chatId) {
    var existing = findChat_(ss, chatId);
    if (existing.assistant_id !== assistantId) throw new Error('That chat belongs to a different assistant.');
  }

  // Conversation context: the saved messages of this chat (capped), then the
  // new user message. Replies that came from a different role than the one
  // answering now are labeled with that role's name, so the current role never
  // mistakes them for its own words. The reply is generated BEFORE anything is
  // written, so a failed AI call writes nothing and the message can simply be
  // sent again.
  var prior = chatId ? chatMessagesFor_(ss, chatId) : [];
  var multiRole = roleId !== assistantId;
  var msgs = [];
  var used = 0;
  for (var i = prior.length - 1; i >= 0 && msgs.length < CHAT_CONTEXT_MAX_MESSAGES; i--) {
    var isReply = prior[i].role === 'assistant';
    var content = String(prior[i].content || '');
    if (isReply && prior[i].assistant_id && prior[i].assistant_id !== roleId) {
      multiRole = true;
      content = '[Reply from "' + (namesById[prior[i].assistant_id] || 'another assistant') + '"]\n' + content;
    }
    if (used + content.length > CHAT_CONTEXT_MAX_CHARS) break;
    used += content.length;
    msgs.unshift({ role: isReply ? 'assistant' : 'user', content: content });
  }
  while (msgs.length && msgs[0].role !== 'user') msgs.shift(); // Claude expects a user turn first
  msgs.push({ role: 'user', content: message });

  var model = preferredModel_(ss);
  var system = buildChatSystem_(ss, roleAssistant, { multiRole: multiRole, chatOwnerName: assistant.name });
  var result = callAnthropic_(apiKey, model, system, msgs);

  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var now = isoNow_();
    var userId = ownerUserId_(ss);
    var chatsTab = ensureTab_(ss, TAB_CHATS, CHATS_HEADERS);
    if (!chatId) {
      chatId = 'chat_' + shortId_();
      appendRow_(ss, TAB_CHATS, chatsTab.headers, {
        chat_id: chatId,
        assistant_id: assistantId,
        title: clip_(firstLine_(message), CHAT_TITLE_LIMIT),
        status: 'active',
        message_count: 0,
        created_at: now,
        updated_at: now,
        created_by: userId
      });
    }

    // Both rows carry the assistant_id of the role this exchange was with —
    // that is how the thread knows (and shows) who answered each message.
    var msgsTab = ensureTab_(ss, TAB_CHAT_MESSAGES, CHAT_MESSAGES_HEADERS);
    appendRow_(ss, TAB_CHAT_MESSAGES, msgsTab.headers, {
      message_id: 'msg_' + shortId_(),
      chat_id: chatId,
      assistant_id: roleId,
      role: 'user',
      content: clip_(message, CELL_TEXT_LIMIT),
      model: '',
      created_at: now,
      created_by: userId
    });
    appendRow_(ss, TAB_CHAT_MESSAGES, msgsTab.headers, {
      message_id: 'msg_' + shortId_(),
      chat_id: chatId,
      assistant_id: roleId,
      role: 'assistant',
      content: clip_(result.text, CELL_TEXT_LIMIT),
      model: result.model || model,
      created_at: isoNow_(),
      created_by: 'ai'
    });

    // Re-read after the writes so the response (and the chat row's counters)
    // reflect exactly what is in the sheet.
    var messages = chatMessagesFor_(ss, chatId);
    var freshChats = readTab_(ss, TAB_CHATS);
    for (var j = 0; j < freshChats.rows.length; j++) {
      if (freshChats.rows[j].chat_id === chatId) {
        updateCells_(ss, TAB_CHATS, freshChats, freshChats.rows[j]._row,
          { updated_at: isoNow_(), message_count: String(messages.length) });
        break;
      }
    }

    var chats = listChatsFor_(ss, assistantId);
    var chat = null;
    for (var k = 0; k < chats.length; k++) {
      if (chats[k].chat_id === chatId) { chat = chats[k]; break; }
    }
    return {
      ok: true,
      chat: chat || { chat_id: chatId },
      messages: messages,
      chats: chats,
      model: result.model || model,
      truncated: result.truncated
    };
  } finally {
    lock.releaseLock();
  }
}

function archiveChat_(body) {
  var chatId = requireStr_(body.chatId, 'chatId');
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var ss = openDb_();
    var tab = ensureTab_(ss, TAB_CHATS, CHATS_HEADERS);
    var chat = null;
    for (var i = 0; i < tab.rows.length; i++) {
      if (tab.rows[i].chat_id === chatId) { chat = tab.rows[i]; break; }
    }
    if (!chat) throw new Error('Chat not found: ' + chatId);
    updateCells_(ss, TAB_CHATS, tab, chat._row, { status: 'archived', updated_at: isoNow_() });
    return { ok: true, chats: listChatsFor_(ss, chat.assistant_id) };
  } finally {
    lock.releaseLock();
  }
}

function findChat_(ss, chatId) {
  var rows = ensureTab_(ss, TAB_CHATS, CHATS_HEADERS).rows;
  for (var i = 0; i < rows.length; i++) {
    if (rows[i].chat_id === chatId && rows[i].status !== 'archived') return rows[i];
  }
  throw new Error('Chat not found: ' + chatId);
}

function chatMessagesFor_(ss, chatId) {
  var rows = ensureTab_(ss, TAB_CHAT_MESSAGES, CHAT_MESSAGES_HEADERS).rows;
  var out = [];
  for (var i = 0; i < rows.length; i++) {
    if (rows[i].chat_id === chatId) out.push(normalizeBoolFields_(rows[i]));
  }
  return out; // append-only tab: sheet order is conversation order
}

function listChatsFor_(ss, assistantId) {
  var rows = ensureTab_(ss, TAB_CHATS, CHATS_HEADERS).rows.filter(function (c) {
    return c.assistant_id === assistantId && c.status !== 'archived';
  });
  rows.sort(function (a, b) { return String(b.updated_at).localeCompare(String(a.updated_at)); });
  return rows.map(normalizeBoolFields_);
}

/* The chat system prompt is built only from database content: the assistant
 * row plus the CURRENT version of every note, grouped by tab. `assistant` is
 * the ROLE that answers (not necessarily the chat's owner); opts.multiRole
 * adds the ground rules for conversations where several roles take part. */
function buildChatSystem_(ss, assistant, opts) {
  var sections = readTab_(ss, TAB_SECTIONS).rows;
  sections.sort(function (a, b) { return Number(a.sort_order || 0) - Number(b.sort_order || 0); });

  var notes = readTab_(ss, TAB_NOTES).rows.filter(function (n) {
    return n.assistant_id === assistant.assistant_id && isTrue_(n.is_current) && n.status !== 'archived';
  });
  sortNewestFirst_(notes);

  var sys = [];
  sys.push('You are the planning copilot for "' + assistant.name + '" — an AI assistant the user is planning ' +
    'inside a workspace called Assistant Studio.');
  if (assistant.summary) sys.push('About this assistant: ' + assistant.summary);
  sys.push('Help the user think through and plan this assistant across its stages (' +
    sections.map(function (s) { return s.label || s.section_key; }).join(', ') +
    '). Be concrete and practical. This is a conversation: answer directly, keep replies reasonably brief, ' +
    'and ask a short clarifying question only when it genuinely helps.');

  if (notes.length) {
    sys.push('Saved notes from the user’s database (the current version of each note thread, grouped by tab). ' +
      'When your answer draws on a note, cite its id in the form [note_id]. If the user asks about project ' +
      'details the notes do not contain, say exactly what is missing instead of guessing.');
    var used = 0;
    var omitted = 0;
    for (var i = 0; i < sections.length; i++) {
      var s = sections[i];
      var lines = [];
      for (var j = 0; j < notes.length; j++) {
        var n = notes[j];
        if (n.section_key !== s.section_key) continue;
        var bodyText = String(n.body || '');
        if (bodyText.length > CHAT_NOTE_CLIP) bodyText = bodyText.slice(0, CHAT_NOTE_CLIP) + ' …[truncated]';
        var line = '- [' + n.note_id + ']' + (n.title ? ' ' + n.title + ':' : '') + ' ' + bodyText;
        if (used + line.length > CHAT_NOTES_MAX_CHARS) { omitted++; continue; }
        used += line.length;
        lines.push(line);
      }
      if (lines.length) sys.push('Tab "' + (s.label || s.section_key) + '":\n' + lines.join('\n'));
    }
    if (omitted) sys.push('(' + omitted + ' more saved note' + (omitted === 1 ? ' was' : 's were') + ' omitted here for length.)');
  } else {
    sys.push('No notes are saved in the database for this assistant yet. You can still discuss and plan freely — ' +
      'but if the user asks about saved content, be clear that nothing is stored yet.');
  }

  if (opts && opts.multiRole) {
    sys.push('This conversation includes more than one role — the user can switch which assistant answers. ' +
      'Earlier replies that came from other roles are prefixed with a label like [Reply from "Name"]; those were ' +
      'not written by you. You are "' + assistant.name + '": answer only as this role, grounded in your own ' +
      'notes above. Never prefix your reply with a bracketed label and never answer on another role\'s behalf.' +
      (opts.chatOwnerName && opts.chatOwnerName !== assistant.name
        ? ' The user started this conversation while working on "' + opts.chatOwnerName + '" and has switched to you for your perspective.'
        : ''));
  }
  return sys.join('\n\n');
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

/* Resolves the key in this order:
 *   1. ANTHROPIC_API_KEY pasted at the top of this file — also saved into
 *      Script Properties so it keeps working after this file is later
 *      replaced with a copy that leaves the paste blank.
 *   2. The key already saved in Script Properties.
 */
function getAnthropicKey_() {
  var props = PropertiesService.getScriptProperties();
  var saved = props.getProperty('ANTHROPIC_API_KEY');
  var pasted = (typeof ANTHROPIC_API_KEY === 'string') ? ANTHROPIC_API_KEY.trim() : '';
  if (pasted) {
    if (pasted !== saved) props.setProperty('ANTHROPIC_API_KEY', pasted);
    return pasted;
  }
  if (saved) return saved;
  throw new Error('No Anthropic API key is connected yet. Paste it once into ANTHROPIC_API_KEY at the top of ' +
    'Code.gs — it is saved and remembered automatically — or set ANTHROPIC_API_KEY in Apps Script → ' +
    'Project Settings → Script Properties.');
}

function callAnthropic_(apiKey, model, system, messages) {
  var payload = {
    model: model,
    max_tokens: MAX_TOKENS,
    thinking: { type: 'adaptive' },
    system: system,
    messages: messages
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
    // The contract rides along so the page can detect a redeployed script
    // (e.g. role switching becoming available) without a full reload.
    contract: CONTRACT_VERSION,
    assistant: assistant,
    notes: notes.map(normalizeBoolFields_),
    instructions: instructions.map(normalizeBoolFields_),
    // The chat list rides along on every assistant payload, so history is in
    // sync whenever the page (re)loads an assistant. The frontend uses its
    // absence to detect an older deployed script.
    chats: listChatsFor_(ss, assistantId)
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

/* Like readTab_, but creates the tab (with the given header row) if it does
 * not exist yet — used for the chat tabs so no manual sheet setup is needed.
 * No LockService here: this can run inside an already-held script lock, and
 * Apps Script locks are not reentrant. The one-time creation race is handled
 * by re-checking after a failed insert. */
function ensureTab_(ss, name, headers) {
  var sheet = ss.getSheetByName(name);
  if (!sheet) {
    try {
      sheet = ss.insertSheet(name);
      sheet.appendRow(headers);
    } catch (e) {
      sheet = ss.getSheetByName(name); // another request created it first
      if (!sheet) throw e;
    }
  }
  return readTab_(ss, name);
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
