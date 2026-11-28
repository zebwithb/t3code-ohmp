import type { AcpAdapterV2Flavor } from "@t3tools/provider-acp/server/adapter";
import { describe, expect, it } from "vite-plus/test";

import { extractOmpElicitationForm } from "./ompAcp.ts";

type ElicitationRequest = Parameters<NonNullable<AcpAdapterV2Flavor["extractElicitationForm"]>>[0];

const request = (properties: Record<string, unknown>): ElicitationRequest =>
  ({
    mode: "form",
    sessionId: "test-session",
    message: "Answer 3 questions",
    requestedSchema: { type: "object", properties },
  }) as ElicitationRequest;

const other = { type: "string", title: "Other (type your own)" };
const choices = [
  { const: " a ", title: "Alpha" },
  { const: "b", title: "Beta" },
];
const single = {
  type: "string",
  title: "Which format?",
  description: "Format",
  oneOf: choices,
};

describe("OMP askDialog elicitation", () => {
  it("keeps each prompt and returns exact choices, including a multi-select with custom text", () => {
    const form = extractOmpElicitationForm(
      request({
        q0: single,
        q0__other: other,
        q1: {
          type: "array",
          title: "Which outputs?",
          description: "Outputs",
          items: { anyOf: choices },
        },
        q1__other: other,
        q2__other: { ...other, description: "What should the file be called?" },
      }),
    )!;
    expect(
      form.questions.map(({ id, header, question, multiSelect }) => [
        id,
        header,
        question,
        multiSelect ?? false,
      ]),
    ).toEqual([
      ["q0", "Format", "Which format?", false],
      ["q1", "Outputs", "Which outputs?", true],
      ["q1__other", other.title, "Which outputs?", false],
      ["q2__other", other.title, "What should the file be called?", false],
    ]);
    expect(
      form.respond({
        q0: " a ",
        q1: ["b", " a "],
        q1__other: "gamma",
        q2__other: "new-name",
      }),
    ).toEqual({
      action: "accept",
      content: { q0: " a ", q1: ["b", " a "], q1__other: "gamma", q2__other: "new-name" },
    });
    expect(form.respond({ q0: "plain text", q1: [] })).toEqual({
      action: "accept",
      content: { q0__other: "plain text", q1: [] },
    });
  });

  it("leaves unrelated and approval forms to the generic handler", () => {
    expect(extractOmpElicitationForm(request({ q0: single, notes: other }))).toBeUndefined();
    expect(
      extractOmpElicitationForm(
        request({
          value: { type: "string", enum: ["Approve and execute", "Refine plan"] },
        }),
      ),
    ).toBeUndefined();
  });
});
