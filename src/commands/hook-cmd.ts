// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The Claude Code hooks `cx install` writes, run by Claude Code with the
// event as JSON on stdin.
//
// `cx hook answer-figures` - Stop. When the model retrieved through this
// server and its final answer holds a figure that no tool result of the turn
// holds, it is sent back once to compute that figure with `sql` (see
// core/answer-figures.ts: a figure computed by hand can be off by a little
// and still read as right).
//
// It never fails the turn: no transcript, or nothing to say, prints nothing
// and exits 0.

import { existsSync, readFileSync } from "node:fs";
import { figuresReason, namesUncomputedReading, toolValues, UNCOMPUTED_READING_REASON, unbackedFigures } from "../core/answer-figures.js";
import { removedHookNote } from "../core/moved.js";
import { RETRIEVAL_TOOLS } from "../mcp/wording.js";

export interface HookCmdOptions {
  /** The server a Stop entry belongs to (`--server`): `answer-figures`
   * acts only on a turn that retrieved through it, and
   * `cx install` tells its own entries from another server's by it. */
  server?: string;
}

/** The hook event this command serves. */
export const HOOK_ANSWER_FIGURES = "answer-figures";
/** The event of the removed memory hook, which an entry an earlier install
 * wrote may still run. */
const REMOVED_HOOK_MEMORY = "memory";

/** The tool names, as Claude Code spells an MCP tool, whose use in a turn
 * means the model retrieved through this server. The server name is the
 * install's; the suffixes are the tools'. */
const RETRIEVAL_TOOL_SUFFIXES = RETRIEVAL_TOOLS.map((tool) => `__${tool}`);

/** One line of a Claude Code session transcript. The format is Claude
 * Code's own and undocumented, so every field is read as optional. */
interface TranscriptEntry {
  type?: string;
  isSidechain?: boolean;
  /** Set on entries Claude Code adds itself rather than the person typed. */
  isMeta?: boolean;
  /** Set on the summary Claude Code writes when it compacts the context
   * mid-turn: it quotes everything before it, never the person's question. */
  isCompactSummary?: boolean;
  /** Set on entries shown in the transcript and never sent as a prompt. */
  isVisibleInTranscriptOnly?: boolean;
  /** The entry's own id, when the transcript carries one. */
  uuid?: string;
  timestamp?: string;
  message?: { content?: unknown };
}

/** How a Stop hook's block reason may come back into the transcript as a
 * user message: it is the hook speaking, never the person's question. */
const STOP_HOOK_FEEDBACK_PREFIX = "Stop hook feedback:";

/** The entries of the turn since the person's last question, from a session
 * transcript (JSON lines): every entry after the last user prompt, a
 * subagent's (`isSidechain`) included for the caller to skip; null when the
 * transcript holds no prompt. */
function turnEntries(jsonl: string): TranscriptEntry[] | null {
  return lastTurn(jsonl)?.entries ?? null;
}

/** The person's last question and the turn's entries after it (see
 * `turnEntries`), or null when the transcript holds no prompt. A prompt is a
 * user message with text and no tool result, typed by the person: an entry
 * Claude Code marks as its own (`isMeta`), the summary of a mid-turn
 * compaction, an entry only shown in the transcript, or a Stop hook's
 * fed-back reason is not one, so a turn spans them. A partial last line,
 * still being written, is not an entry. */
function lastTurn(jsonl: string): { prompt: TranscriptEntry; entries: TranscriptEntry[] } | null {
  const entries: TranscriptEntry[] = [];
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object") entries.push(parsed as TranscriptEntry);
    } catch {
      /* a partial last line while Claude Code is still writing: not an entry */
    }
  }
  const isPrompt = (e: TranscriptEntry) => {
    if (e.type !== "user" || e.isSidechain || e.isMeta === true || e.isCompactSummary === true || e.isVisibleInTranscriptOnly === true) return false;
    const content = e.message?.content;
    if (typeof content === "string") return content.trim().length > 0 && !content.trimStart().startsWith(STOP_HOOK_FEEDBACK_PREFIX);
    if (!Array.isArray(content)) return false;
    const blocks = content as Array<{ type?: string; text?: unknown }>;
    const texts = blocks.filter((b) => b.type === "text" && typeof b.text === "string").map((b) => String(b.text).trimStart());
    return texts.length > 0 && !texts.some((t) => t.startsWith(STOP_HOOK_FEEDBACK_PREFIX)) && !blocks.some((b) => b.type === "tool_result");
  };
  let from = -1;
  for (let i = 0; i < entries.length; i++) if (isPrompt(entries[i])) from = i;
  return from < 0 ? null : { prompt: entries[from], entries: entries.slice(from + 1) };
}

/** A `tool_result` block's text: its string content, or its text parts. */
function toolResultTexts(block: { content?: unknown }): string[] {
  if (typeof block.content === "string") return [block.content];
  if (!Array.isArray(block.content)) return [];
  return (block.content as Array<{ text?: unknown }>).filter((p) => typeof p.text === "string").map((p) => p.text as string);
}

/** The tool calls the model made since the person's last question, from a
 * session transcript: every `tool_use` block of its own messages after the
 * last user prompt, in order, with its input; a subagent's are not its own. */
export function transcriptToolUses(jsonl: string): Array<{ name: string; input: Record<string, unknown> }> {
  return toolUsesOf(turnEntries(jsonl) ?? []);
}

/** The tool calls of a turn's entries (`transcriptToolUses`), for a caller
 * that has already read the transcript. */
function toolUsesOf(turn: readonly TranscriptEntry[]): Array<{ name: string; input: Record<string, unknown> }> {
  const uses: Array<{ name: string; input: Record<string, unknown> }> = [];
  for (const e of turn) {
    if (e.type !== "assistant" || e.isSidechain) continue;
    const content = e.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content as Array<{ type?: string; name?: string; input?: unknown }>) {
      if (block.type !== "tool_use" || typeof block.name !== "string") continue;
      const input = block.input && typeof block.input === "object" && !Array.isArray(block.input) ? (block.input as Record<string, unknown>) : {};
      uses.push({ name: block.name, input });
    }
  }
  return uses;
}

/** The names of the tool calls the model made since the person's last
 * question (`transcriptToolUses`). */
export function transcriptToolCalls(jsonl: string): string[] {
  return transcriptToolUses(jsonl).map((u) => u.name);
}

/** What Claude Code puts in place of a character of a server's name that
 * may not appear in a tool's name. */
const TOOL_NAME_UNSAFE = /[^A-Za-z0-9_-]/g;

/** A server's name as Claude Code spells it inside its tools' names
 * (`mcp__<server>__<tool>`): every character outside `[A-Za-z0-9_-]` becomes
 * `_`. `cx install` refuses such names, so this matters only for an entry
 * written by hand or by an earlier version. */
export function toolServerName(server: string): string {
  return server.replace(TOOL_NAME_UNSAFE, "_");
}

/** Whether the turn's tool calls retrieved through server `server` - its
 * `mcp__<server>__` search, find or sql - or, with no server named,
 * through any server's. Each installed server's Stop entries name their own
 * (`--server`), so two servers in one project send the model back once for
 * a turn that used one of them, not once per server, and a turn that used
 * only some other server's `search` is not sent back at all. Memory waits on
 * its own server's entries alike (`memoryRows`), so it waits only for a
 * block that will come. */
function retrievedThrough(calls: string[], server?: string): boolean {
  const prefix = server === undefined ? "mcp__" : `mcp__${toolServerName(server)}__`;
  return calls.some((name) => name.startsWith(prefix) && RETRIEVAL_TOOL_SUFFIXES.some((s) => name.endsWith(s)));
}

/** The turn's final reply and every tool result it saw, from a session
 * transcript: the reply is the model's text after the last thing that came
 * back to it - a tool result, or a message Claude Code added such as a Stop
 * hook's reason for sending it back - and the results are each
 * `tool_result` block's text (a string, or its text blocks). A subagent's
 * lines are neither. */
export function transcriptReplyAndResults(jsonl: string): { reply: string; results: string[] } {
  return replyAndResultsOf(turnEntries(jsonl) ?? []);
}

/** The reply and results of a turn's entries (`transcriptReplyAndResults`),
 * for a caller that has already read the transcript. */
function replyAndResultsOf(turn: readonly TranscriptEntry[]): { reply: string; results: string[] } {
  const results: string[] = [];
  let reply: string[] = [];
  for (const e of turn) {
    if (e.isSidechain) continue;
    const blocks = Array.isArray(e.message?.content) ? (e.message.content as Array<{ type?: string; text?: unknown; content?: unknown }>) : [];
    if (e.type === "user") {
      reply = [];
      for (const b of blocks) if (b.type === "tool_result") results.push(...toolResultTexts(b));
    } else if (e.type === "assistant") {
      for (const b of blocks) if (b.type === "text" && typeof b.text === "string") reply.push(b.text);
    }
  }
  return { reply: reply.join("\n"), results };
}

/** The figures Stop hook's output: when the model retrieved through this
 * server in this turn and its final answer holds figures that none of the
 * turn's tool results hold, or its reply names a reading it did not compute,
 * it is sent back once (`decision: block`) with both reasons that apply;
 * otherwise nothing. `stop_hook_active` set means a Stop hook already sent it
 * back in this turn, and it is let go rather than looped - a figure it
 * cannot compute is still answered. `server` is the entry's own
 * (`retrievedThrough`). */
export function hookFiguresOutput(input: string, readFile: (path: string) => string | null, server?: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch {
    return null;
  }
  const event = parsed as { transcript_path?: unknown; stop_hook_active?: unknown } | null;
  if (!event || typeof event !== "object" || typeof event.transcript_path !== "string") return null;
  if (event.stop_hook_active === true) return null;
  const transcript = readFile(event.transcript_path);
  if (transcript === null) return null;
  const reasons = figureReasons(lastTurn(transcript)?.entries ?? [], server);
  return reasons.length ? JSON.stringify({ decision: "block", reason: reasons.join(" ") }) : null;
}

/** Why the figures hook sends a turn back, from the turn's entries: empty
 * when it did not retrieve through `server`, or when every figure of its
 * reply is in a tool result and it names no reading it did not compute. */
function figureReasons(turn: readonly TranscriptEntry[], server?: string): string[] {
  if (!retrievedThrough(toolUsesOf(turn).map((u) => u.name), server)) return [];
  const { reply, results } = replyAndResultsOf(turn);
  const unbacked = unbackedFigures(reply, results.flatMap(toolValues));
  return [...(unbacked.length ? [figuresReason(unbacked)] : []), ...(namesUncomputedReading(reply) ? [UNCOMPUTED_READING_REASON] : [])];
}

export async function hookCmd(event: string, opts: HookCmdOptions): Promise<void> {
  // The memory hook was removed: an entry an earlier install wrote still
  // runs it on every stop, so it says so on stderr - which never blocks a
  // stop - and writes nothing. Any other event exits quietly.
  if (event === REMOVED_HOOK_MEMORY) console.error(removedHookNote());
  if (event !== HOOK_ANSWER_FIGURES) return;
  let input = "";
  try {
    input = readFileSync(0, "utf8");
  } catch {
    return;
  }
  const readFile = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : null);
  const output = hookFiguresOutput(input, readFile, opts.server);
  if (output !== null) process.stdout.write(output);
}
