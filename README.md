# Assistant Studio — connected to the AI Projects database

A single-page workspace (`index.html`) for planning AI assistants across five tabs
(Ideas, Database, Features, Design, Deployment), backed by the **AI Projects**
Google Sheet through a Google Apps Script web app. It also has a **Chat** view —
persistent conversations with a history sidebar, stored in the same sheet. Within
one conversation you can switch which assistant ("role") answers, and every reply
is labeled with the icon and name of the role that wrote it.

```
index.html  (GitHub Pages / browser)
    │  POST JSON  { action, ... }
    ▼
Apps Script web app  (apps-script/Code.gs — your /exec URL)
    │                         │
    ▼                         ▼
AI Projects Google Sheet   Anthropic API (key stays in Script Properties)
(users, assistants, sections, notes, instructions, knowledge_base, ai_runs,
 chats, chat_messages)
```

## Accuracy first

This integration was built with one priority: **what you see is exactly what is
in the database.**

- The page loads assistants, tabs, notes, and instructions **fresh from the
  sheet** on every start. Nothing is seeded, cached, or invented in the browser.
- Saves are written to the sheet first; the UI re-renders **only from the
  server's authoritative response** (no optimistic UI).
- Notes and instructions are **never overwritten**. Every save appends a new row
  with `version + 1`, marks it `is_current = TRUE`, and flips the previous
  version to `FALSE` / `superseded` — exactly the rule written in the sheet's
  `_README` tab. Writes are wrapped in `LockService` so concurrent saves can't
  corrupt the version chain.
- AI advice is generated **only from database content** (the tab's saved notes
  plus its current instructions). The prompt orders Claude to cite the
  `note_id`s it used and to say when the notes don't contain enough information
  instead of guessing. Every run is logged to `ai_runs` with the exact
  `context_note_ids`, `instruction_id`, model, prompt, and response, and the UI
  shows that provenance under each result.
- Chats follow the same rules. Every message — yours and the assistant's — is a
  row in `chat_messages`, appended in order and never edited; every conversation
  is a row in `chats`. Each message row stores the `assistant_id` of the role
  that was answering when it was written, which is exactly what the thread's
  per-reply role labels render from. The history sidebar and the open thread render **only
  from the sheet's rows**, re-synced each time an assistant loads. Removing a
  chat from history archives the row (`status: archived`); nothing is erased.
- Failures are shown in full (banner or toast with the real error), never
  papered over with placeholder content.

## One-time setup (about 2 minutes)

The web app URL in `index.html` is already yours. The only step is putting the
matching backend code into the Apps Script project attached to the sheet:

1. Open the **AI Projects** Google Sheet → **Extensions → Apps Script**.
2. Replace the code with the contents of [`apps-script/Code.gs`](apps-script/Code.gs).
   - To connect Anthropic access, paste your key **once** into
     `ANTHROPIC_API_KEY` at the top of the file — it is saved into Script
     Properties automatically and remembered from then on, so you never have
     to enter it in settings again (later code updates can leave the paste
     blank).
   - A key already set in **Project Settings → Script Properties** is
     untouched — this file reads the same property.
3. **Deploy → Manage deployments → Edit (pencil) → Version: New version → Deploy.**
   - Editing the *existing* deployment keeps your current `/exec` URL, so the
     frontend keeps working with no change. (Creating a brand-new deployment
     would mint a different URL — if you do that, update `CONFIG.API_URL` at the
     top of `index.html`.)

Until step 3 is done, the page detects that the deployed script doesn't have the
database actions yet and shows these instructions instead of fake data.

## Chat & history

The chat bubble in the top bar opens the **Chat** view for the current
assistant:

- The conversation thread sits on the left; **History** is the sidebar on the
  right, listing every conversation for this assistant (newest first) with its
  title, last-activity time, and message count. On phones the sidebar folds
  into a `History (n)` toggle above the thread.
- **+ New chat** starts a fresh conversation. It isn't written to the sheet
  until you send the first message — the chat is then created and titled from
  that message.
- Sending a message asks Claude (grounded in the assistant's current saved
  notes, citing `note_id`s) and writes **both** messages to `chat_messages`;
  the thread you see afterwards is the server's read-back of those rows. If the
  AI call fails, nothing is written and your message is put back in the box.
- Click any history entry to load that conversation fresh from the sheet —
  since every chat is stored there, you can pull an old one up any time, from
  any device. The trash icon removes a chat from history (archives the row).

### Switching roles in the same chat

The **Talking with** picker above the thread lets a *different* assistant
answer inside the same conversation — ask your marketing assistant something,
then switch to the legal one for its opinion without leaving the thread:

- Every reply is labeled with the **icon and name of the role that wrote it**,
  and a divider marks each hand-off (“Now talking with …”), so it's easy to
  follow who said what.
- Replies are always grounded in the **responding role's own saved notes**, and
  earlier replies from other roles are labeled in the model's context so a role
  never mistakes them for its own words.
- Each `chat_messages` row stores the `assistant_id` of the role that produced
  that exchange; the chat row keeps the assistant the conversation was started
  with, which is whose history sidebar it appears in.
- Opening an old conversation resumes with whoever answered last; **+ New
  chat** starts back with the workspace's current assistant.
- Role switching needs contract **v4** in the deployed Apps Script. On an older
  deployment the picker is hidden and chat behaves exactly as before — update
  `apps-script/Code.gs` and deploy a new version (same steps as above) to
  enable it.

The `chats` and `chat_messages` tabs are **created automatically** in the AI
Projects sheet the first time they're needed — no manual sheet setup. If the
deployed Apps Script is older than this contract, the Chat view shows the
exact update steps instead of a non-working UI.

## API contract (version 4)

`GET /exec` → `{ "ok": true, "service": "ai-projects-assistant", "version": 4, "actions": [...] }`

All real calls are `POST /exec` with a JSON body (sent as `text/plain` to avoid
a CORS preflight, which Apps Script cannot answer). Every response is
`{ ok: true, ... }` or `{ ok: false, error }`.

| Action | Body | Returns |
|---|---|---|
| `listWorkspace` | — | `user`, `sections` (sorted), `assistants` (non-archived) |
| `openAssistant` | `assistantId` | `assistant`, all `notes` (newest first), all `instructions` for it |
| `addNote` | `assistantId`, `sectionKey`, `body`, optional `title`/`tags`/`meta`/`noteGroupId` | the new `note` + fresh `assistant`/`notes`/`instructions` |
| `saveInstructions` | `assistantId`, `sectionKey`, `role`, `task`, `outcome`, `knowledge`, `rules` | `changed` + fresh payload (no duplicate row if nothing changed) |
| `createAssistant` | `name`, optional `summary`/`accentColor`/`icon` | the new `assistant` + fresh `assistants` list |
| `aiAdvice` | `assistantId`, `sectionKey`, `trigger`: `advice` \| `layering` | `advice`, `model`, `runId`, `contextNoteIds`, `instructionId`, `truncated` |
| `openChat` | `chatId` | the `chat` row + its `messages` in conversation order |
| `chatMessage` | `assistantId`, `message`, optional `chatId` (omit to start a new chat), optional `roleAssistantId` (a different assistant answers in the same chat; defaults to `assistantId`) | updated `chat`, all `messages`, fresh `chats` list, `model`, `truncated` |
| `archiveChat` | `chatId` | fresh `chats` list (the row is archived, not deleted) |

`openAssistant` (and every payload built from it) now also returns `chats` —
the non-archived chat rows for that assistant, most recently active first —
which is how history syncs on every load. Assistant payloads also carry
`contract`, so the page detects a redeployed script (e.g. role switching
becoming available) without a full reload; the frontend only sends
`roleAssistantId` when the deployed contract is ≥ 4, so an older backend is
never asked to answer as a role it doesn't understand.

### Guided new-assistant setup

**+ New assistant** opens an in-page setup flow instead of dropping you into an
empty workspace:

1. Name the assistant (plus an optional one-line summary) — it is created in
   the `assistants` tab immediately (`status: draft`), so nothing lives only in
   the browser.
2. The flow then walks each stage from your `sections` table in order (Ideas →
   Database → Features → Design → Deployment). Each **Save & continue** writes
   that entry to the `notes` tab as `v1` of that stage — server-confirmed
   before the flow advances, with a green "v1 saved" marker if you step back.
   **Skip for now** moves on without writing; **Back** revisits a stage
   (saving again there appends the next version, per the normal rules);
   **Finish later** keeps everything saved so far and opens the workspace.
3. Finishing loads the assistant fresh from the database and reports exactly
   how many stages were saved.

### Versioning semantics

- `addNote` without `noteGroupId` supersedes the tab's most recent current note
  (the composer's "Saved as the next version" behavior). If the tab is empty it
  starts a new group at `v1`. Passing `noteGroupId` versions that specific group
  — the sheet supports multiple concurrent groups per tab (see the seeded
  Features tab), and the UI displays every row truthfully with its own
  `v# · current` / superseded badge.
- `saveInstructions` versions per assistant + tab
  (`instruction_group_id`), same supersede rule.

### AI model

The backend uses the `default_model` from your `users.preferences` in the sheet
(currently `claude-opus-4-8`), falling back to `claude-opus-4-8` if unset. The
Anthropic key never leaves Apps Script.

## Files

| File | Purpose |
|---|---|
| `index.html` | The web app UI. `CONFIG.API_URL` at the top of the script points at your `/exec` deployment. |
| `apps-script/Code.gs` | The complete backend — paste into the sheet's Apps Script project. |
