import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { parseProse } from "../web/src/prose-parse.ts";

describe("parseProse, the markdown a brief is written in", () => {
  test("splits paragraphs, headings and bullet lists, nesting a bullet two spaces deeper under the one above", () => {
    const text = [
      "Sets up the project.",
      "It is the first piece.",
      "",
      "### Build",
      "- `internal/model`:",
      "  - `Mutant`",
      "  - `Status`",
      "    - `killed`",
      "- `cmd/gomust`",
      "",
      "### Owns",
      "- `go.mod`",
    ].join("\n");
    expect(parseProse(text)).toEqual([
      { kind: "paragraph", text: "Sets up the project.\nIt is the first piece." },
      { kind: "heading", text: "Build" },
      {
        kind: "list",
        items: [
          {
            text: "`internal/model`:",
            items: [
              { text: "`Mutant`", items: [] },
              { text: "`Status`", items: [{ text: "`killed`", items: [] }] },
            ],
          },
          { text: "`cmd/gomust`", items: [] },
        ],
      },
      { kind: "heading", text: "Owns" },
      { kind: "list", items: [{ text: "`go.mod`", items: [] }] },
    ]);
  });

  test("keeps a fenced block as code, markdown marks and all, and joins a wrapped bullet's next line to it", () => {
    const text = ["Run:", "```sh", "### not a heading", "- not a bullet", "```", "- a bullet that", "  carries on", "after"].join("\n");
    expect(parseProse(text)).toEqual([
      { kind: "paragraph", text: "Run:" },
      { kind: "code", text: "### not a heading\n- not a bullet" },
      { kind: "list", items: [{ text: "a bullet that carries on", items: [] }] },
      { kind: "paragraph", text: "after" },
    ]);
  });

  test("a plain brief from before the template is one paragraph per blank-line block", () => {
    expect(parseProse("Owns src/api.ts.\n\nSign every retry.")).toEqual([
      { kind: "paragraph", text: "Owns src/api.ts." },
      { kind: "paragraph", text: "Sign every retry." },
    ]);
  });

  test("every brief in the planning skill's worked example opens with plain words and has Build and Owns", () => {
    const skill = readFileSync(new URL("../plugin/skills/atree-plan/SKILL.md", import.meta.url), "utf8");
    const briefs = [...skill.matchAll(/--brief - <<'EOF'\n([\s\S]*?)\nEOF$/gm)].map((m) => m[1]!);
    expect(briefs).toHaveLength(4);
    for (const brief of briefs) {
      const blocks = parseProse(brief);
      expect(blocks[0]?.kind, brief).toBe("paragraph");
      const headings = blocks.flatMap((b) => (b.kind === "heading" ? [b.text] : []));
      expect(headings, brief).toEqual(expect.arrayContaining(["Build", "Owns"]));
      expect(brief, "no {a, b, c} run-ons").not.toMatch(/\{[^}]*,[^}]*\}/);
    }
  });
});
