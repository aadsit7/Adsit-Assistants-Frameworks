# Assistant Studio — connected to the AI Projects database

A single-page workspace (`index.html`) for planning AI assistants across five tabs
(Ideas, Database, Features, Design, Deployment), backed by the **AI Projects**
Google Sheet through a Google Apps Script web app.

```
index.html  (GitHub Pages / browser)
    │  POST JSON  { action, ... }
    ▼
Apps Script web app  (apps-script/Code.gs — your /exec URL)
    │                         │
    ▼                         ▼
AI Projects Google Sheet   Anthropic API (key stays in Script Properties)
(users, assistants, sections, notes, instructions, knowledge_base, ai_runs)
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
- Failures are shown in full (banner or toast with the real error), never
  papered over with placeholder content.

## One-time setup (about 2 minutes)

The web app URL in `index.html` is already yours. The only step is putting the
matching backend code into the Apps Script project attached to the sheet:

1. Open the **AI Projects** Google Sheet → **Extensions → Apps Script**.
2. Replace the code with the contents of [`apps-script/Code.gs`](apps-script/Code.gs).
   - Your `ANTHROPIC_API_KEY` in **Project Settings → Script Properties** is
     untouched — this file reads the same property.
3. **Deploy → Manage deployments → Edit (pencil) → Version: New version → Deploy.**
   - Editing the *existing* deployment keeps your current `/exec` URL, so the
     frontend keeps working with no change. (Creating a brand-new deployment
     would mint a different URL — if you do that, update `CONFIG.API_URL` at the
     top of `index.html`.)

Until step 3 is done, the page detects that the deployed script doesn't have the
database actions yet and shows these instructions instead of fake data.

## API contract (version 2)

`GET /exec` → `{ "ok": true, "service": "ai-projects-assistant", "version": 2, "actions": [...] }`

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
