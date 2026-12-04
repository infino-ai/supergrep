// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// `cx hook answer-figures` beside another server's: each server's entry acts
// on a turn that retrieved through that server only, and a turn's tool calls
// are read from the transcript with their inputs.

import { describe, expect, it } from "vitest";
import { hookFiguresOutput, transcriptToolUses } from "../src/commands/hook-cmd.js";

/** One transcript line as Claude Code writes it. */
const line = (entry: Record<string, unknown>) => JSON.stringify(entry);
const user = (text: string, extra: Record<string, unknown> = {}) => line({ type: "user", message: { role: "user", content: [{ type: "text", text }] }, ...extra });
const toolResult = (text: string, id = "t1") => line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: text }] } });
const assistant = (blocks: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) =>
  line({ type: "assistant", message: { role: "assistant", content: blocks }, ...extra });
const toolUse = (name: string, input: Record<string, unknown>, id = "t1") => ({ type: "tool_use", id, name, input });

const TRANSCRIPT_PATH = "/s/t.jsonl";
const stopEvent = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({ session_id: "sess-1", transcript_path: TRANSCRIPT_PATH, cwd: "/repo", hook_event_name: "Stop", stop_hook_active: false, ...extra });
const reader = (transcript: string) => (p: string) => (p === TRANSCRIPT_PATH ? transcript : null);

describe("two servers installed in one project", () => {
  // Each server's figures entry acts on a turn that retrieved through that
  // server only, so a turn that used one server is sent back once, not once
  // per installed server.
  const retrievedThroughOne = [
    user("What is the average balance?"),
    assistant([toolUse("mcp__code-context__sql", { query: "SELECT 1" }, "a1")]),
    toolResult("{\"rows\":[{\"n\":12}]}", "a1"),
    assistant([{ type: "text", text: "The average balance is 4,812.37." }]),
  ].join("\n");

  it("sends the model back once, from the server it retrieved through", () => {
    const read = reader(retrievedThroughOne);
    expect(hookFiguresOutput(stopEvent(), read, "code-context")).not.toBeNull();
    expect(hookFiguresOutput(stopEvent(), read, "staging")).toBeNull();
  });

  it("reads a server's tools under the name Claude Code gives them", () => {
    // Claude Code writes `code.context`'s tools as `mcp__code_context__...`.
    const dotted = retrievedThroughOne.replace(/mcp__code-context__/g, "mcp__code_context__");
    expect(hookFiguresOutput(stopEvent(), reader(dotted), "code.context")).not.toBeNull();
  });
});

describe("the tool calls read from a transcript", () => {
  it("carry their inputs, the model's own only", () => {
    const transcript = [
      user("q"),
      assistant([toolUse("Write", { file_path: "/repo/a.md" })]),
      assistant([toolUse("Write", { file_path: "/repo/b.md" })], { isSidechain: true }),
    ].join("\n");
    expect(transcriptToolUses(transcript)).toEqual([{ name: "Write", input: { file_path: "/repo/a.md" } }]);
  });
});
