import { type UserInputAttachmentAnswerPayload } from "@t3tools/contracts";
import { composerContextProviderTextForDisplay } from "@t3tools/shared/composerContextReferences";

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function getQuestionAnswerText(value: unknown): string {
  // Answers holding context chips are stored in provider form.
  if (typeof value === "string") return composerContextProviderTextForDisplay(value);
  if (Array.isArray(value)) return value.map(getQuestionAnswerText).filter(Boolean).join(", ");
  const nested = record(value);
  return nested ? getQuestionAnswerText(nested.answers) : "";
}

function tableCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/(?<!\\)\|$/, "")
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim().replace(/\\\|/g, "|"));
}

function isTableDelimiterRow(line: string | undefined, columns: number): boolean {
  if (line === undefined) return false;
  const cells = tableCells(line);
  return cells.length === columns && cells.every((cell) => /^:?-+:?$/.test(cell));
}

// Flattened GFM tables read as rows of pipes, so a one-line preview keeps only the prose
// around them, or the header cells when the question is only a table.
function questionTextForPreview(text: string): string {
  const lines = text.split(/\r?\n/);
  const prose: string[] = [];
  const tableHeaders: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    const header = line.includes("|") ? tableCells(line) : undefined;
    if (header && isTableDelimiterRow(lines[index + 1], header.length)) {
      tableHeaders.push(...header.filter(Boolean));
      index += 2;
      while (lines[index]?.includes("|")) index += 1;
      continue;
    }
    prose.push(line);
    index += 1;
  }
  return prose.join(" ").replace(/\s+/g, " ").trim() || tableHeaders.join(", ");
}

export function getQuestionTextPreview(answer: UserInputAttachmentAnswerPayload): string {
  return Object.values(answer.questionTextById ?? {})
    .map(questionTextForPreview)
    .filter(Boolean)
    .join(" · ");
}

export function getQuestionAnswerPreview(answer: UserInputAttachmentAnswerPayload): string {
  const answers = Object.values(answer.answers).map(getQuestionAnswerText).filter(Boolean);
  const attachments = Object.values(answer.attachmentsByQuestionId)
    .flat()
    .map((attachment) => attachment.name);
  return answers.length > 0 || attachments.length > 0
    ? (answers.length > 0 ? answers.join(" · ") : attachments.join(", "))
        .replace(/\s+/g, " ")
        .trim()
    : getQuestionTextPreview(answer);
}

export function hasQuestionAnswer(answer: UserInputAttachmentAnswerPayload): boolean {
  return (
    Object.values(answer.answers).some(getQuestionAnswerText) ||
    Object.values(answer.attachmentsByQuestionId).some((attachments) => attachments.length > 0)
  );
}
