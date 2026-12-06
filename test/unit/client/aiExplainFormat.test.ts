// Pure unit tests for AI explanation Markdown formatter (client/views/detail/aiExplainFormat.ts).

import assert from "node:assert/strict";
import { test } from "node:test";
import { formatExplainMarkdown } from "../../../client/views/detail/aiExplainFormat.ts";

test("formatExplainMarkdown formats populated sections and omits empty ones", () => {
  const full = formatExplainMarkdown(
    {
      title: "Add health check",
      summary: "Exposes a startup probe.",
      highlights: ["Add /health handler", "Log startup time"],
      risks: ["Check log parser compatibility"],
      references: [
        { label: "Entry point", path: "src/app.ts", hash: "abc1234" },
        { label: "Notes", path: "", hash: "" },
      ],
    },
    { highlights: "Key Changes", risks: "Risks", references: "References" },
  );
  assert.equal(
    full,
    [
      "## Add health check",
      "Exposes a startup probe.",
      "### Key Changes\n- Add /health handler\n- Log startup time",
      "### Risks\n- Check log parser compatibility",
      "### References\n- Entry point (`abc1234` · `src/app.ts`)\n- Notes",
    ].join("\n\n"),
  );

  const minimal = formatExplainMarkdown(
    { title: "Tiny fix", summary: "Fix typo.", highlights: [], risks: [], references: [] },
    { highlights: "Key Changes", risks: "Risks", references: "References" },
  );
  assert.equal(minimal, "## Tiny fix\n\nFix typo.");
});
