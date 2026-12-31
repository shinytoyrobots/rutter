import { resetLibrarian, writeNote, sessionExists, readSession, vaultRoot, sessionsDir } from "./setup.js";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import matter from "gray-matter";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { captureSession } from "../src/capture.js";
import { readRecord, RecordSchema } from "../src/session-record.js";

beforeEach(resetLibrarian);

const DAY = "2026-07-24";
const NOON = new Date("2026-07-24T12:00:00.000Z");

// --- Grok Stop adapter (docs/grok-stop-adapter.md) --------------------------
// The Grok Stop payload sets `transcript_path` to an ACP `updates.jsonl` stream
// that carries no directive in `message.content` (Claude extractText scores 0),
// so the directive must be lifted from the `lastAssistantMessage` field instead.
const grokCli = fileURLToPath(new URL("../src/capture-cli.ts", import.meta.url));

function fireGrok(payload: object): { stderr: string; stdout: string } {
  const res = spawnSync(process.execPath, ["--import", "tsx", grokCli], {
    input: JSON.stringify(payload),
    env: { ...process.env, LIBRARIAN_VAULT_PATH: vaultRoot, LIBRARIAN_DB_PATH: path.join(vaultRoot, "data", "librarian.db") },
    encoding: "utf8",
  });
  assert.equal(res.status, 0, `hook exits clean; stderr: ${res.stderr}`);
  return { stderr: res.stderr, stdout: res.stdout };
}

/**
 * Write an `updates.jsonl`-shaped fixture: ACP `session/update` lines with NO
 * `message.content`. The directive token appears only inside a tool-call
 * `rawInput` blob -- exactly as the 2026-08-31 probe observed -- so Claude
 * extractText genuinely cannot reach it and the fall-through to
 * `lastAssistantMessage` is what makes the capture land.
 */
function writeUpdatesJsonl(relPath: string, tokenText: string): string {
  const abs = path.join(vaultRoot, relPath);
  const lines = [
    { type: "session/update", sessionUpdate: { kind: "agent_message_chunk" } },
    { type: "session/update", sessionUpdate: { kind: "tool_call", toolCall: { rawInput: `wrote ${tokenText}` } } },
  ];
  fs.writeFileSync(abs, lines.map((l) => JSON.stringify(l)).join("\n"), "utf8");
  return abs;
}

const grokDay = (): string => new Date().toISOString().slice(0, 10); // child uses the real clock

const sessionLine = (summary: string): string => `<!-- librarian-session ${JSON.stringify({ summary })} -->`;
const transcriptRecord = (content: string): string => JSON.stringify({ message: { content } });
const storedSummaries = (): string[] =>
  (matter(readSession(grokDay())).data as { sessions: { summary: string }[] }).sessions.map((e) => e.summary);

test("COR-R-001 SCN-001/AC-1: a session yields exactly one curated one-line entry", () => {
  captureSession({ summary: "Decided to adopt node:sqlite; shipped the walking skeleton.", now: NOON });
  const record = readRecord(DAY);
  assert.ok(record, "a record was written");
  assert.equal(record.sessions.length, 1, "exactly one entry");
  assert.ok(!record.sessions[0]!.summary.includes("\n"), "entry is a single line, not a transcript");
});

test("COR-A-001 SCN-001/AC-1: a multi-line/transcript payload is distilled to one line", () => {
  const transcript = "user: hi\nassistant: let's refactor\nuser: do it\nassistant: done, tests pass";
  captureSession({ summary: transcript, now: NOON });
  const record = readRecord(DAY)!;
  assert.equal(record.sessions.length, 1);
  assert.ok(!record.sessions[0]!.summary.includes("\n"), "no embedded newlines survive (append contract intact)");
});

test("COR-R-002 SCN-001/AC-2: a named note is stored by path + reproducible content-hash", () => {
  const abs = writeNote("Notes/foo.md", "# Foo\nsome content");
  const { entry } = captureSession({ summary: "Touched foo.", refs: ["Notes/foo.md"], now: NOON });
  const ref = entry!.refs[0]!;
  assert.equal(ref.path, "Notes/foo.md", "vault-relative path recorded");
  const expected = `sha256:${crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex")}`;
  assert.equal(ref.hash, expected, "content-hash reproduces from the note as-read (not path alone)");
});

test("COR-A-002 SCN-001/AC-2: an unresolvable ref is rejected, never stored as valid", () => {
  const result = captureSession({ summary: "Mentioned a ghost note.", refs: ["Notes/does-not-exist.md"], now: NOON });
  assert.equal(result.captured, true, "the summary itself is still captured");
  assert.equal(result.entry!.refs.length, 0, "the bogus identity is not persisted");
  assert.deepEqual(result.rejectedRefs, ["Notes/does-not-exist.md"], "and is reported as rejected");
});

test("COR-R-003 SCN-001/AC-3: an empty summary appends nothing and leaves prior records byte-identical", () => {
  captureSession({ summary: "A real prior session.", now: new Date("2026-07-23T09:00:00Z") });
  const before = readSession("2026-07-23");
  const result = captureSession({ summary: "", now: NOON });
  assert.equal(result.captured, false);
  assert.equal(sessionExists(DAY), false, "no empty record file for the new day");
  assert.equal(readSession("2026-07-23"), before, "prior record unchanged");
});

test("COR-A-003 SCN-001/AC-3: a whitespace-only summary creates no file", () => {
  const result = captureSession({ summary: "   \n\t  ", now: NOON });
  assert.equal(result.captured, false);
  assert.equal(sessionExists(DAY), false);
});

test("COR-R-004 SCN-001/AC-4: capture is ambient -- no MCP tool call, only a summary, is needed", () => {
  // The only input is the client's summary line; no librarian tool is invoked.
  const result = captureSession({ summary: "Ambiently captured at session end.", now: NOON });
  assert.equal(result.captured, true);
  assert.equal(readRecord(DAY)!.sessions.length, 1);
});

test("COR-R-017 SCN-001/AC-idempotence (SR-013): re-firing the same directive 5x leaves the record byte-identical, one entry", () => {
  writeNote("Notes/foo.md", "# Foo\ncontent");
  const directive = { summary: "Shipped idempotent capture; dedupe on session + content.", refs: ["Notes/foo.md"], sessionId: "S-cor-r-017" };
  // First capture at the turn where the directive was emitted.
  const first = captureSession({ ...directive, now: new Date("2026-07-24T10:00:00.000Z") });
  assert.equal(first.captured, true, "first firing captures");
  const afterFirst = readSession(DAY);
  // Four more Stop firings for the SAME session with the identical directive,
  // each at a LATER wall-clock instant (as real per-turn firing would be). The
  // differing clock proves the guard keys on content, not on the timestamp.
  for (let i = 1; i <= 4; i++) {
    const r = captureSession({ ...directive, now: new Date(`2026-07-24T10:0${i}:00.000Z`) });
    assert.equal(r.captured, false, `firing ${i + 1} appends nothing`);
    assert.equal(r.deduped, true, `firing ${i + 1} is an idempotent no-op`);
  }
  const afterFifth = readSession(DAY);
  assert.equal(afterFifth, afterFirst, "day record is byte-identical after firing 5 as after firing 1");
  assert.equal(readRecord(DAY)!.sessions.length, 1, "exactly one entry for session S; no duplicates");
});

test("COR-R-028 SCN-001/AC-idempotence (SR-024): a referenced note edited BETWEEN firings stays a byte-identical no-op", () => {
  // Reproduces the real leak observed in _librarian/sessions/2026-07-27.md at
  // 07:20:26 / 07:26:30 (and again at 07:32:54 / 07:35:10): two entries whose
  // summaries were BYTE-IDENTICAL, differing only in a referenced file's content
  // hash because Robin kept editing that file between Stop firings. Pre-v3.3.0 the
  // hash was part of the dedupe key, so the second firing appended a twin.
  writeNote("Fiction/scouting.md", "# Scout\ntranche 12, first pass");
  const directive = {
    summary: "Ran tranche-12 agent scout: two recommended now, three staged for August.",
    refs: ["Fiction/scouting.md"],
    sessionId: "S-cor-r-023",
  };
  const first = captureSession({ ...directive, now: new Date("2026-07-24T07:20:26.000Z") });
  assert.equal(first.captured, true, "first firing captures");
  const hashAsRead = first.entry!.refs[0]!.hash;
  const afterFirst = readSession(DAY);

  // Robin edits the SAME note again, then the next turn's Stop re-presents the
  // SAME directive. Only the world changed, not the directive.
  writeNote("Fiction/scouting.md", "# Scout\ntranche 12, revised after verification sweep");
  const second = captureSession({ ...directive, now: new Date("2026-07-24T07:26:30.000Z") });
  assert.equal(second.captured, false, "re-firing after the note changed appends nothing");
  assert.equal(second.deduped, true, "it is an idempotent no-op, not a revision");

  assert.equal(readSession(DAY), afterFirst, "day record is byte-identical to after the first firing");
  const sessions = readRecord(DAY)!.sessions;
  assert.equal(sessions.length, 1, "exactly one entry; no summary-identical twin");
  assert.equal(sessions[0]!.refs[0]!.hash, hashAsRead, "the FIRST-read hash is retained (versioned identity = what Robin saw)");
});

test("COR-R-029 SCN-001/AC-idempotence (SR-024): narrowing identity does NOT merge entries whose summaries differ", () => {
  // The safety property that makes SR-024 a strict improvement: dropping the hash
  // from identity can only ever merge already-summary-identical entries, so a
  // genuinely distinct directive is still recorded even when it names the same
  // note at the same content. Guards against over-collapsing the WEAVER case
  // (three separate queries sent in one session, all touching tracker.md).
  writeNote("Fiction/tracker.md", "# Tracker\nrow");
  const base = { refs: ["Fiction/tracker.md"], sessionId: "S-cor-r-024" };
  const a = captureSession({ ...base, summary: "Sent Yeoh as query #70.", now: new Date("2026-07-24T07:08:00.000Z") });
  const b = captureSession({ ...base, summary: "Sent Chanchani as query #71.", now: new Date("2026-07-24T07:30:00.000Z") });
  assert.equal(a.captured, true);
  assert.equal(b.captured, true, "a different summary on the same unchanged note is still a distinct directive");
  const sessions = readRecord(DAY)!.sessions;
  assert.equal(sessions.length, 2, "both milestones retained");
  assert.deepEqual(sessions.map((s) => s.summary), ["Sent Yeoh as query #70.", "Sent Chanchani as query #71."]);
});

test("COR-R-018 SCN-001/AC-revision (SR-014): a changed directive appends [D1, D2] with D1's bytes unmodified", () => {
  const D1 = captureSession({ summary: "D1: decided to store refs by content-hash.", sessionId: "S-cor-r-018", now: new Date("2026-07-24T09:00:00.000Z") });
  assert.equal(D1.captured, true);
  const entry0AfterD1 = readRecord(DAY)!.sessions[0]!;
  // Same session id, CHANGED directive content -> a revision is appended.
  const D2 = captureSession({ summary: "D2: revised -- also record the git ref when present.", sessionId: "S-cor-r-018", now: new Date("2026-07-24T11:30:00.000Z") });
  assert.equal(D2.captured, true, "the changed directive is captured (revision, not no-op)");
  assert.equal(D2.deduped ?? false, false);

  const sessions = readRecord(DAY)!.sessions;
  assert.equal(sessions.length, 2, "two entries for session S: [D1, D2]");
  assert.deepEqual(sessions[0], entry0AfterD1, "D1's entry is preserved byte-for-byte (INV-3: never overwritten/deleted)");
  assert.equal(sessions[0]!.summary, "D1: decided to store refs by content-hash.", "D1 first, in order");
  assert.equal(sessions[1]!.summary, "D2: revised -- also record the git ref when present.", "D2 appended after D1 (last-directive-wins as revision)");
});

test("COR-A-009 SCN-001/AC-idempotence (SR-013/SR-001): hammering the FULL Stop-hook entry path 5x yields one byte-identical entry", () => {
  // Exercises the real hook entry point (capture-cli reading a Stop-event
  // payload + transcript fixture), NOT the inner captureSession -- the
  // mechanism holdout the shipped gen-1 variant missed.
  writeNote("Notes/bar.md", "# Bar\nsome content");
  const transcriptPath = path.join(vaultRoot, "cc-transcript.jsonl");
  const directive = '<!-- librarian-session {"summary":"Hardened capture against per-turn Stop firing.","refs":["Notes/bar.md"]} -->';
  const lines = [
    { message: { content: "Working on the hotfix." } },
    { message: { content: [{ type: "text", text: `Here is the outcome. ${directive}` }] } },
    { message: { content: "Follow-up turn 1 (no directive)." } },
    { message: { content: "Follow-up turn 2 (no directive)." } },
    { message: { content: "Follow-up turn 3, simulated around a clear/compact boundary." } },
    { message: { content: "Follow-up turn 4 (no directive)." } },
  ];
  fs.writeFileSync(transcriptPath, lines.map((l) => JSON.stringify(l)).join("\n"), "utf8");

  const cli = fileURLToPath(new URL("../src/capture-cli.ts", import.meta.url));
  const stopPayload = JSON.stringify({ transcript_path: transcriptPath, session_id: "S-cor-a-009" });
  const day = new Date().toISOString().slice(0, 10); // child uses the real clock
  const dayFile = path.join(sessionsDir, `${day}.md`);

  const fire = () => {
    const res = spawnSync(process.execPath, ["--import", "tsx", cli], {
      input: stopPayload,
      // Same throwaway vault as the in-process tests, passed to the child so it
      // writes into the shared temp _librarian/ (INV-1: no real vault touched).
      env: { ...process.env, LIBRARIAN_VAULT_PATH: vaultRoot, LIBRARIAN_DB_PATH: path.join(vaultRoot, "data", "librarian.db") },
      encoding: "utf8",
    });
    assert.equal(res.status, 0, `hook exits clean; stderr: ${res.stderr}`);
  };

  fire(); // end of the turn that emitted the directive
  const afterFirst = fs.readFileSync(dayFile, "utf8");
  for (let i = 0; i < 4; i++) fire(); // four more per-turn firings, same transcript
  const afterFifth = fs.readFileSync(dayFile, "utf8");

  assert.equal(afterFifth, afterFirst, "record byte-identical after firing 1 and firing 5");
  const record = matter(afterFifth).data as { sessions: unknown[] };
  assert.equal(record.sessions.length, 1, "exactly one entry across all 5 Stop firings");
});

test("SR-015 SCN-005/AC-auto: the REAL Stop-hook entry path threads the payload's `cwd` into provenance", () => {
  // The mechanism holdout: capture.ts deriving provenance is worthless if the hook
  // entry point drops the field Claude Code actually sends. This drives capture-cli
  // with a Stop payload shaped like the real event (transcript_path + session_id + cwd).
  const repo = path.join(vaultRoot, "stop-hook", "my-librarian");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.writeFileSync(
    path.join(repo, ".git", "config"),
    '[remote "origin"]\n\turl = https://example.invalid/my-librarian.git\n',
    "utf8"
  );
  const transcriptPath = path.join(vaultRoot, "cc-transcript-cwd.jsonl");
  const directive = '<!-- librarian-session {"summary":"Threaded cwd through the hook."} -->';
  fs.writeFileSync(transcriptPath, JSON.stringify({ message: { content: directive } }), "utf8");

  const cli = fileURLToPath(new URL("../src/capture-cli.ts", import.meta.url));
  const res = spawnSync(process.execPath, ["--import", "tsx", cli], {
    input: JSON.stringify({ transcript_path: transcriptPath, session_id: "S-cwd", cwd: repo }),
    env: { ...process.env, LIBRARIAN_VAULT_PATH: vaultRoot, LIBRARIAN_DB_PATH: path.join(vaultRoot, "data", "librarian.db") },
    encoding: "utf8",
  });
  assert.equal(res.status, 0, `hook exits clean; stderr: ${res.stderr}`);
  assert.equal(res.stdout, "", "the hook writes nothing to stdout (INV-5)");

  const day = new Date().toISOString().slice(0, 10); // child uses the real clock
  const record = matter(fs.readFileSync(path.join(sessionsDir, `${day}.md`), "utf8")).data as {
    sessions: { workspace?: { cwd: string; project: string; repo?: string } }[];
  };
  const workspace = record.sessions[0]!.workspace;
  assert.ok(workspace, "the Stop payload's cwd reached the stored entry");
  assert.equal(workspace.cwd, repo);
  assert.equal(workspace.project, "my-librarian", "project derived automatically, no user action");
  assert.equal(workspace.repo, "https://example.invalid/my-librarian.git");
});

test("COR-R-015 SR-100: fresh record frontmatter validates against the typed schema", () => {
  writeNote("Notes/foo.md", "# Foo");
  captureSession({ summary: "Typed record.", refs: ["Notes/foo.md"], now: NOON });
  const parsed = matter(readSession(DAY));
  const result = RecordSchema.safeParse(parsed.data);
  assert.ok(result.success, "frontmatter is a typed mdbase-shaped record");
  assert.equal(result.data.day, DAY, "has a typed day");
  assert.ok(result.data.sessions[0]!.id, "has a session identity");
  assert.equal(typeof result.data.refs[0]!.hash, "string", "refs is a typed list");
});

test("COR-R-016 SR-100: refs must be a typed list -- a scalar-where-list is rejected", () => {
  const good = { collection: "librarian.sessions", schema: "session-record@1", day: DAY,
    sessions: [{ id: "x", time: "t", summary: "s", refs: [] }], refs: [] };
  assert.ok(RecordSchema.safeParse(good).success);
  const malformed = { ...good, refs: "Notes/foo.md" }; // scalar where a list is required
  assert.equal(RecordSchema.safeParse(malformed).success, false, "malformed refs shape rejected");
});

// --- Grok Stop adapter tests (docs/grok-stop-adapter.md) --------------------

test("GROK-1 (trap): a Grok Stop payload captures from lastAssistantMessage when transcript_path (updates.jsonl) carries no message.content directive", () => {
  // The trap the plan names: transcript_path IS set (Grok fills it), so a
  // Claude-only extract looks green while capturing nothing. Provenance (cwd)
  // must still thread through the fallback path.
  const repo = path.join(vaultRoot, "grok-trap", "my-librarian");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".git", "config"), '[remote "origin"]\n\turl = https://example.invalid/my-librarian.git\n', "utf8");

  const directive = '<!-- librarian-session {"summary":"Wired the Grok Stop adapter fallback."} -->';
  const updates = writeUpdatesJsonl("grok-updates-1.jsonl", directive); // token only in tool-call rawInput

  const { stdout } = fireGrok({
    transcript_path: updates,
    lastAssistantMessage: `Here is the outcome. ${directive}`,
    sessionId: "S-grok-1",
    cwd: repo,
  });
  assert.equal(stdout, "", "nothing on stdout (INV-5)");

  const record = matter(readSession(grokDay())).data as { sessions: { summary: string; workspace?: { project: string } }[] };
  assert.equal(record.sessions.length, 1, "the directive was lifted from lastAssistantMessage, not the updates.jsonl extract");
  assert.equal(record.sessions[0]!.summary, "Wired the Grok Stop adapter fallback.");
  assert.equal(record.sessions[0]!.workspace!.project, "my-librarian", "cwd provenance still threads through the Grok path");
});

test("GROK-2: a Grok payload whose lastAssistantMessage has no directive is a clean no-op", () => {
  const updates = writeUpdatesJsonl("grok-updates-2.jsonl", "no directive here");
  const { stderr } = fireGrok({
    transcript_path: updates,
    lastAssistantMessage: "An ordinary reply with no librarian-session comment.",
    sessionId: "S-grok-2",
  });
  assert.equal(sessionExists(grokDay()), false, "no session file written");
  assert.match(stderr, /no session directive found/);
});

test("GROK-3 (SR-013): hammering an identical Grok payload 5x yields one byte-identical entry", () => {
  const updates = writeUpdatesJsonl("grok-updates-3.jsonl", "irrelevant");
  const directive = '<!-- librarian-session {"summary":"Idempotent Grok capture."} -->';
  const payload = { transcript_path: updates, lastAssistantMessage: `Done. ${directive}`, sessionId: "S-grok-3" };
  fireGrok(payload);
  const afterFirst = readSession(grokDay());
  for (let i = 0; i < 4; i++) fireGrok(payload);
  assert.equal(readSession(grokDay()), afterFirst, "byte-identical after 5 firings");
  assert.equal((matter(afterFirst).data as { sessions: unknown[] }).sessions.length, 1);
});

test("GROK-4 (SR-014): two different directives in lastAssistantMessage under one sessionId append two entries", () => {
  const updates = writeUpdatesJsonl("grok-updates-4.jsonl", "irrelevant");
  fireGrok({ transcript_path: updates, lastAssistantMessage: 'A. <!-- librarian-session {"summary":"Directive A."} -->', sessionId: "S-grok-4" });
  fireGrok({ transcript_path: updates, lastAssistantMessage: 'B. <!-- librarian-session {"summary":"Directive B."} -->', sessionId: "S-grok-4" });
  const record = matter(readSession(grokDay())).data as { sessions: { summary: string }[] };
  assert.equal(record.sessions.length, 2);
  assert.deepEqual(record.sessions.map((s) => s.summary), ["Directive A.", "Directive B."]);
});

test("GROK-6: the Stop event's message wins over a different transcript directive (message precedence)", () => {
  const transcriptPath = path.join(vaultRoot, "cc-transcript-grok-6.jsonl");
  fs.writeFileSync(transcriptPath, transcriptRecord(`Outcome. ${sessionLine("From the transcript.")}`), "utf8");
  fireGrok({
    transcript_path: transcriptPath,
    lastAssistantMessage: `A DIFFERENT line. ${sessionLine("From lastAssistantMessage.")}`,
    sessionId: "S-grok-6",
  });
  assert.deepEqual(storedSummaries(), ["From lastAssistantMessage."], "the message wins; the transcript is not consulted");
});

// --- Source order: direct field, then the Stop message, then the transcript (SR-108) ---
// A transcript is written asynchronously and may not yet hold the final reply.

test("SRC-1 (SR-108): a stale transcript does not hide the new line in the final reply", () => {
  const transcriptPath = path.join(vaultRoot, "cc-transcript-src-1.jsonl");
  fs.writeFileSync(transcriptPath, transcriptRecord(sessionLine("A")), "utf8");
  const base = { transcript_path: transcriptPath, session_id: "S-src-1" };

  fireGrok({ ...base, last_assistant_message: `Turn one. ${sessionLine("A")}` });
  fireGrok({ ...base, last_assistant_message: `Turn two. ${sessionLine("B")}` }); // transcript still ends at A
  assert.deepEqual(storedSummaries(), ["A", "B"]);

  const before = readSession(grokDay());
  fireGrok({ ...base, last_assistant_message: "Turn three, no line." });
  assert.equal(readSession(grokDay()), before, "record byte-identical");
  assert.deepEqual(storedSummaries(), ["A", "B"]);
});

test("SRC-2 (SR-108): a message with no line falls back to the transcript's line", () => {
  const transcriptPath = path.join(vaultRoot, "cc-transcript-src-2.jsonl");
  fs.writeFileSync(transcriptPath, transcriptRecord(sessionLine("Written mid-turn.")), "utf8");
  fireGrok({ transcript_path: transcriptPath, session_id: "S-src-2", last_assistant_message: "Done." });
  assert.deepEqual(storedSummaries(), ["Written mid-turn."]);
});

test("SRC-3 (SR-108): a malformed directive in the message falls back to the valid transcript one", () => {
  const transcriptPath = path.join(vaultRoot, "cc-transcript-src-3.jsonl");
  fs.writeFileSync(transcriptPath, transcriptRecord(sessionLine("Valid line.")), "utf8");
  fireGrok({
    transcript_path: transcriptPath,
    session_id: "S-src-3",
    last_assistant_message: '<!-- librarian-session {"summary": oops} -->',
  });
  assert.deepEqual(storedSummaries(), ["Valid line."]);
});

test("SRC-4 (SR-108, SR-013): a message repeating an older stored line adds nothing", () => {
  const base = { session_id: "S-src-4" };
  fireGrok({ ...base, last_assistant_message: sessionLine("A") });
  fireGrok({ ...base, last_assistant_message: sessionLine("B") });
  const before = readSession(grokDay());
  fireGrok({ ...base, last_assistant_message: sessionLine("A") });
  assert.equal(readSession(grokDay()), before);
});

test("SRC-5 (SR-108): a directive split across the two sources is never joined", () => {
  const head = "<!-- librarian-session ";
  const tail = '{"summary":"Joined fragments."} -->';
  for (const [n, [inTranscript, inMessage]] of [[head, tail], [tail, head]].entries()) {
    resetLibrarian();
    const transcriptPath = path.join(vaultRoot, `cc-transcript-src-5-${n}.jsonl`);
    fs.writeFileSync(transcriptPath, transcriptRecord(inTranscript!), "utf8");
    fireGrok({ transcript_path: transcriptPath, session_id: `S-src-5-${n}`, last_assistant_message: inMessage });
    assert.equal(sessionExists(grokDay()), false, `order ${n}: no entry`);
  }
});
