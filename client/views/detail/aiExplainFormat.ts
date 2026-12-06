// Pure Markdown serializer for copying structured AI explanations to the clipboard.
// Pure (.ts, no React/RN/DOM imports) so unit tests verify formatting directly.

import type { AiExplainRef } from "../../../shared/rpc/ai.ts";

export interface ExplainMarkdownInput {
  title: string;
  summary: string;
  highlights: readonly string[];
  risks: readonly string[];
  references: readonly AiExplainRef[];
}

export interface ExplainMarkdownLabels {
  highlights: string;
  risks: string;
  references: string;
}

/** Formats a structured AI commit/range explanation as clean GitHub-flavored Markdown. */
export function formatExplainMarkdown(input: ExplainMarkdownInput, labels: ExplainMarkdownLabels): string {
  const sections: string[] = [];
  if (input.title.trim()) sections.push(`## ${input.title.trim()}`);
  if (input.summary.trim()) sections.push(input.summary.trim());
  if (input.highlights.length > 0) {
    sections.push([`### ${labels.highlights}`, ...input.highlights.map((item) => `- ${item}`)].join("\n"));
  }
  if (input.risks.length > 0) {
    sections.push([`### ${labels.risks}`, ...input.risks.map((item) => `- ${item}`)].join("\n"));
  }
  if (input.references.length > 0) {
    const lines = input.references.map((ref) => {
      const target = [ref.hash ? `\`${ref.hash}\`` : "", ref.path ? `\`${ref.path}\`` : ""].filter(Boolean).join(" · ");
      return target ? `- ${ref.label} (${target})` : `- ${ref.label}`;
    });
    sections.push([`### ${labels.references}`, ...lines].join("\n"));
  }
  return sections.join("\n\n").trim();
}
