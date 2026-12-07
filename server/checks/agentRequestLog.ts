/**
 * The Agent requests screen's tagging, with no database: which model answers
 * a rule could have given, and which it must not claim. Half of these are the
 * negatives — writing new words, a review, a question back, a whole-page
 * rewrite are the model's job and must never be counted as rule work, or the
 * screen would recommend replacing the part of the agent that needs a model.
 */
import assert from "node:assert/strict";
import { candidateLabel, digestLines, requestText, ruleCandidate } from "../src/services/agentRequestLog.js";
import { websiteRequestAction } from "../src/services/websiteAccess.js";

let checks = 0;
function check(name: string, condition: unknown) { assert.ok(condition, name); checks++; }

const model = { answeredBy: { provider: "nvidia", level: "simple" } };
const change = (fieldId: string, property: string, before: string, after: string) => ({ fieldId, property, before, after });
const plan = (changes: ReturnType<typeof change>[], extra: Record<string, unknown> = {}) => ({ ...model, actionKind: "instruction", pages: [{ changes }], ...extra });

// Rule work.
check("same colour on several buttons", ruleCandidate(plan([change("a", "color", "red", "#0A84FF"), change("b", "color", "blue", "#0A84FF")])) === "same-color-on-many");
check("one style change", ruleCandidate(plan([change("a", "font-size", "16px", "18px")])) === "one-font-size");
check("same words replaced everywhere", ruleCandidate(plan([change("a", "value", "024 000 0000", "055 111 1111"), change("b", "value", "024 000 0000", "055 111 1111")])) === "find-replace");
check("one block removed", ruleCandidate({ ...model, actionKind: "structure", pages: [], structuralActions: [{ kind: "remove" }] }) === "structure:remove");
check("undo", ruleCandidate({ ...model, actionKind: "command", pages: [], editorCommand: "undo" }) === "command:undo");

// The model's job.
check("a rule's answer is not a candidate", ruleCandidate({ actionKind: "font", pages: [{ changes: [change("a", "font-family", "A", "B")] }] }) === null);
check("new words for one element is writing", ruleCandidate(plan([change("a", "value", "Old headline", "New headline")])) === null);
check("different words on two elements is writing", ruleCandidate(plan([change("a", "value", "x", "One"), change("b", "value", "x", "Two")])) === null);
check("different values is not one change", ruleCandidate(plan([change("a", "color", "", "red"), change("b", "color", "", "blue")])) === null);
check("two properties is not one change", ruleCandidate(plan([change("a", "color", "", "red"), change("a", "font-size", "", "18px")])) === null);
check("a review is judgement", ruleCandidate(plan([change("a", "alt", "", "x")], { actionKind: "review" })) === null);
check("a question back is not rule work", ruleCandidate({ ...model, actionKind: "clarify", pages: [] }) === null);
check("a whole-page rewrite is not rule work", ruleCandidate(plan([], { documentHtmlUpdates: { p1: {} } })) === null);
check("changes plus structure is not one change", ruleCandidate(plan([change("a", "color", "", "red")], { structuralActions: [{ kind: "remove" }] })) === null);

// Words.
check("labels read as English", candidateLabel("same-color-on-many") === "Same color set on several elements" && candidateLabel("structure:remove") === "One block removed");
check("a form action is put into words", requestText({ action: "replace_color", fromColor: "#fff", toColor: "#000" }) === "Replace colour #fff with #000");
const lines = digestLines({ days: 7, total: 10, byRoute: { model: 8, rule: 2 }, applied: 6, failed: 0, costUsd: 0.12, byKind: [{ kind: "content", count: 5 }],
  candidates: [{ candidate: "find-replace", label: "Find and replace the same words", count: 4, examples: ["change 024 to 055"] }] });
check("digest says how much a rule could do", lines.some((line) => line.includes("4 model answers (50% of them)")));

// The gate: reporting an outcome is an editor's action, on that site.
check("outcome is classified edit", websiteRequestAction("POST", "/sites/s1/agent/requests/r1/outcome") === "edit");

console.log(`agentRequestLog: ${checks} checks passed`);
