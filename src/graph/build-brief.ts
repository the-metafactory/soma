import { selectMarkdownSections } from "../core/index";
import { normalizeKind } from "./work-graph";

export const LIVE_PROBE = "Live probe";
const NEEDS_CLARIFICATION = "[NEEDS CLARIFICATION]";
export const REPOSITORY_MISMATCH = "repository-mismatch";
const REPOSITORY_LINE = /^Repository:[\t ]*([\w.-]+(?:\/[\w.-]+)+)/gm;

const COMMENT = /<!--[\s\S]*?-->/g;

const HIDDEN_ELEMENT = /^(?:pre|blockquote|h[1-6]|script|style)$/;
const LINE_ELEMENT = /^(?:br|p|div|li|tr|summary|details)$/;

/**
 * The visible text of an HTML block, without what `prose` drops from Markdown.
 * An HTML parser finds the tag boundaries, since a quoted attribute may hold
 * `>`, `<!--` or a tag.
 */
function htmlText(block: string): string {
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
          if (element.tagName !== "br") element.after("\n");
        }
        element.removeAndKeepContent();
      },
    })
    .onDocument({ comments: (comment) => { comment.remove(); } })
    .transform(block)
    // The parser leaves unmatched end tags. One that ends a line element may
    // have opened in an earlier block, so it breaks the line; an inline one
    // is ignored, as a browser ignores it.
    .replace(/<\/([a-z][^\s/<>]*)[^<>]*>/gi, (_tag, name: string) => (LINE_ELEMENT.test(name.toLowerCase()) ? "\n" : ""))
    .replace(/^[\t ]+/gm, "");
  return `${text}\n`;
}

/**
 * The text a reader sees as prose: an indented line that continues a paragraph
 * is part of it, while code, quotes, comments and headings are dropped. Only a
 * list item's first line carries its marker, so a `Repository:` that opens an
 * item does not count, but one on the item's later lines does.
 */
function prose(markdown: string): string {
  return Bun.markdown.render(markdown, {
    paragraph: (text) => `${text}\n`,
    listItem: (text) => `- ${text}\n`,
    code: () => "",
    blockquote: () => "",
    html: htmlText,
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
