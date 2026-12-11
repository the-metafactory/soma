import { selectMarkdownSections } from "../core/index";
import { normalizeKind } from "./work-graph";

export const LIVE_PROBE = "Live probe";
const NEEDS_CLARIFICATION = "[NEEDS CLARIFICATION]";
export const REPOSITORY_MISMATCH = "repository-mismatch";
const REPOSITORY_LINE = /^Repository:[\t ]*([\w.-]+(?:\/[\w.-]+)+)/gm;

const COMMENT = /<!--[\s\S]*?-->/g;

const HIDDEN_ELEMENT = /^(?:pre|blockquote|h[1-6]|script|style)$/;
const LINE_ELEMENT = /^(?:br|p|div|li|tr|summary|details)$/;

type OpenElements = Map<string, number>;

function count(open: OpenElements, name: string, by: number): void {
  open.set(name, (open.get(name) ?? 0) + by);
}

/**
 * The visible text of an HTML block, without what `prose` drops from Markdown.
 * An HTML parser finds the tag boundaries, since a quoted attribute may hold
 * `>`, `<!--` or a tag. `open` counts the line elements that earlier blocks
 * left open.
 */
function htmlText(block: string, open: OpenElements): string {
  const opened: OpenElements = new Map();
  const text = new HTMLRewriter()
    .on("*", {
      element(element) {
        if (HIDDEN_ELEMENT.test(element.tagName)) {
          element.remove();
          return;
        }
        if (LINE_ELEMENT.test(element.tagName)) {
          element.before("\n");
          // `<br>` has no end tag to write after.
          if (element.tagName !== "br") {
            const name = element.tagName;
            element.after("\n");
            count(opened, name, 1);
            element.onEndTag(() => count(opened, name, -1));
          }
        }
        element.removeAndKeepContent();
      },
    })
    .onDocument({ comments: (comment) => { comment.remove(); } })
    .transform(block)
    // The parser leaves unmatched end tags, which a browser ignores unless
    // they close an element an earlier block opened. `</p>` and `</br>` break
    // the line even unmatched.
    .replace(/<\/([a-z][^\s/<>]*)[^<>]*>/gi, (_tag, tagName: string) => {
      const name = tagName.toLowerCase();
      if (name === "p" || name === "br") return "\n";
      if (!open.get(name)) return "";
      count(open, name, -1);
      return "\n";
    })
    .replace(/^[\t ]+/gm, "");
  for (const [name, left] of opened) count(open, name, left);
  return `${text}\n`;
}

/**
 * The text a reader sees as prose: an indented line that continues a paragraph
 * is part of it, while code, quotes, comments and headings are dropped. Only a
 * list item's first line carries its marker, so a `Repository:` that opens an
 * item does not count, but one on the item's later lines does.
 */
function prose(markdown: string): string {
  const open: OpenElements = new Map();
  return Bun.markdown.render(markdown, {
    paragraph: (text) => `${text}\n`,
    listItem: (text) => `- ${text}\n`,
    code: () => "",
    blockquote: () => "",
    html: (block) => htmlText(block, open),
    heading: () => "",
    // A comment inside a paragraph arrives as text, not as `html`.
  }).replace(COMMENT, "");
}

/** The `owner/name` of each `Repository:` line in the prose under `## Touches`; empty when the body names none. */
export function declaredRepositories(body = ""): string[] {
  return selectMarkdownSections(body, ["Touches"]).sections.flatMap((section) =>
    // A sentence's closing period is not part of the name.
    Array.from(prose(section.markdown).matchAll(REPOSITORY_LINE), (match) => match[1].replace(/\.+$/, "")));
}

/** A brief's own declaration governs; a brief without one inherits its parent's. */
export function governingRepositories(own: readonly string[], parentBody: string | undefined): readonly string[] {
  return own.length > 0 ? own : declaredRepositories(parentBody);
}

/** The first declared repository that is not the one the node is filed in. */
export function foreignRepository(declared: readonly string[], filedIn: string): string | undefined {
  return declared.find((repository) => repository.toLowerCase() !== filedIn.toLowerCase());
}

/** Structural readiness only; callers decide whether to report or refuse work. */
export function buildBriefMissing(body = ""): string[] {
  const missing: string[] = [];
  if (!/^## Deliverable[\t ]*\r?$/m.test(body)) missing.push("## Deliverable");
  if (!/^## Acceptance criteria[\t ]*\r?$/m.test(body)) missing.push("## Acceptance criteria");
  if (body.includes(NEEDS_CLARIFICATION)) missing.push(NEEDS_CLARIFICATION);
  const criteria = selectMarkdownSections(body, ["Acceptance criteria"]).sections;
  if (!criteria.some((section) => /^Live probe:[\t ]*\S/m.test(section.markdown))) missing.push(LIVE_PROBE);
  return missing;
}

/**
 * What the verbs that file a node refuse on. Only a build node is a brief; the
 * clarification marker is refused for every kind. Live probe readiness is
 * reported by audit, not enforced at filing.
 */
export function filingBriefMissing(kind: unknown, body = ""): string[] {
  const build = normalizeKind(kind) === "build";
  return buildBriefMissing(body).filter((entry) => entry !== LIVE_PROBE && (build || entry === NEEDS_CLARIFICATION));
}
