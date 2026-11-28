import type { AcpAdapterV2Flavor } from "@t3tools/provider-acp/server/adapter";
import { parseElicitationForm } from "@t3tools/provider-acp/server/elicitationForm";
import * as Schema from "effect/Schema";

const isForm = Schema.is(
  Schema.Struct({ properties: Schema.Record(Schema.String, Schema.Unknown) }),
);
const choice = Schema.Struct({
  const: Schema.String,
  title: Schema.String,
});
const questionText = {
  title: Schema.String,
  description: Schema.optional(Schema.NullOr(Schema.String)),
};
const isQuestion = Schema.is(
  Schema.Union([
    Schema.Struct({
      ...questionText,
      type: Schema.Literal("string"),
      oneOf: Schema.Array(choice),
    }),
    Schema.Struct({
      ...questionText,
      type: Schema.Literal("array"),
      items: Schema.Struct({ anyOf: Schema.Array(choice) }),
    }),
  ]),
);
const isCompanion = Schema.is(
  Schema.Struct({
    type: Schema.Literal("string"),
    title: Schema.Literal("Other (type your own)"),
    description: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);
const companionSuffix = "__other";
const questionId = /^q\d+$/;

/** OMP puts the prompt in title and the short header in description. */
export const extractOmpElicitationForm: NonNullable<
  AcpAdapterV2Flavor["extractElicitationForm"]
> = (request) => {
  if (request.mode !== "form" || !isForm(request.requestedSchema)) return undefined;
  const { properties } = request.requestedSchema;
  // All fields must match askDialog's layout before reinterpreting their display text.
  for (const [id, field] of Object.entries(properties)) {
    if (questionId.test(id)) {
      if (!isQuestion(field) || !isCompanion(properties[id + companionSuffix])) return undefined;
    } else if (
      !id.endsWith(companionSuffix) ||
      !questionId.test(id.slice(0, -companionSuffix.length)) ||
      !isCompanion(field)
    ) {
      return undefined;
    }
  }
  const form = parseElicitationForm(request.requestedSchema, request.message);
  if (!form?.questions.length) return undefined;

  return {
    questions: form.questions.map((question, index) => {
      const id = question.id;
      const field = properties[id];
      if (isQuestion(field)) {
        return {
          ...question,
          header: field.description?.trim() || `Question ${index + 1}`,
          question: field.title.trim() || request.message,
        };
      }
      const main = properties[id.slice(0, -companionSuffix.length)];
      if (isQuestion(main)) {
        return { ...question, question: main.title.trim() || request.message };
      }
      return question;
    }),
    respond: (answers) => {
      const content = form.content(answers);
      return content === undefined ? { action: "cancel" } : { action: "accept", content };
    },
  };
};
