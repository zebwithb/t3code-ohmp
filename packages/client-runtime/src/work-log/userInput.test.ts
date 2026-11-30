import { describe, expect, it } from "vite-plus/test";

import {
  getQuestionAnswerPreview,
  getQuestionAnswerText,
  getQuestionTextPreview,
} from "./userInput.js";

// Shape the web client submits for an answer holding a review-comment chip.
const answerWithReviewComment = [
  "See my note: [Review comment: notes.md L2; ref=review-comment_c1]",
  "",
  '<t3_context version="1">',
  '<context kind="review-comment" id="review-comment_c1">',
  "file: notes.md",
  "range: L2 (2-2)",
  "comment:",
  "  Rename this",
  "diff:",
  "  +line changed",
  "</context>",
  "</t3_context>",
].join("\n");

describe("question answer display", () => {
  it("keeps the provider context envelope out of answer history and preview", () => {
    const history = getQuestionAnswerText(answerWithReviewComment);
    const preview = getQuestionAnswerPreview({
      requestId: "request-1",
      answers: { q1: answerWithReviewComment },
      attachmentsByQuestionId: {},
      questionTextById: { q1: "What should change?" },
    });

    expect(history).toBe("See my note: [Review comment: notes.md L2]");
    expect(preview).toContain("See my note:");
    expect(preview).not.toContain("<t3_context");

    const typedXml =
      'Use this XML literally: <t3_context version="1"><context kind="review-comment" id="example">keep me</context></t3_context>';
    expect(getQuestionAnswerText(typedXml)).toBe(typedXml);
  });
});

describe("question text preview", () => {
  const fruitQuestion = [
    "Fruit prices this week:",
    "",
    "| Fruit | Price (per kg) |",
    "| --- | --- |",
    "| Apple | €2.49 |",
    "| Banana | €1.79 |",
    "",
    "Would you buy any of these at these prices?",
  ].join("\n");
  const tableOnlyQuestion = ["Fruit | Price \\| VAT", ":--- | ---:", "Apple | €2.49"].join("\n");
  const answer = (questionTextById: Record<string, string>) => ({
    requestId: "request-1",
    answers: {},
    attachmentsByQuestionId: {},
    questionTextById,
  });

  it("leaves GFM tables out of the one-line heading", () => {
    expect(getQuestionTextPreview(answer({ q1: fruitQuestion, q2: "Pick  a\nday" }))).toBe(
      "Fruit prices this week: Would you buy any of these at these prices? · Pick a day",
    );
  });

  it("names the header cells when the question is only a table", () => {
    expect(getQuestionTextPreview(answer({ q1: tableOnlyQuestion }))).toBe("Fruit, Price | VAT");
  });

  it("keeps pipes that do not form a table", () => {
    expect(getQuestionTextPreview(answer({ q1: "Use a | b\n---\nor c?" }))).toBe(
      "Use a | b --- or c?",
    );
  });

  it("falls back to the cleaned question text when nothing was answered", () => {
    expect(getQuestionAnswerPreview(answer({ q1: fruitQuestion }))).toBe(
      "Fruit prices this week: Would you buy any of these at these prices?",
    );
  });
});
