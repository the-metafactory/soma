import { selectMarkdownSections } from "../core/index";
import { normalizeKind } from "./work-graph";

export const LIVE_PROBE = "Live probe";
const NEEDS_CLARIFICATION = "[NEEDS CLARIFICATION]";
export const REPOSITORY_MISMATCH = "repository-mismatch";

const HIDDEN_ELEMENT = /^(?:pre|blockquote|h[3-6]|script|style)$/;
const SECTION_HEADING = /^h[12]$/;
const LINE_ELEMENT = /^(?:br|p|div|li|tr|summary|details)$/;

// Control characters mark where a section heading opens and where its title ends.
const HEADING = "\u0001";
const HEADING_END = "\u0002";
const CODE = "\u0003";
const MARKERS = new RegExp(`[${HEADING}${HEADING_END}${CODE}]`, "g");
// Inline code may hold the name, but a line that opens in code is an example.
const REPOSITORY_LINE = new RegExp(`^Repository:[\\t ]*${CODE}?([\\w.-]+(?:/[\\w.-]+)+)`, "gm");

/**
 * The text a reader sees as prose, with each H1 and H2 marked: code, quotes,
 * comments and lower headings are dropped. The whole body is rendered and
 * parsed once, so an end tag closes what an earlier block or section opened,
 * and a quoted attribute may hold `>`, `<!--` or a tag. Only a list item's
 * first line carries its marker, so a `Repository:` that opens an item does
 * not count, but one on the item's later lines does.
 */
function visibleText(markdown: string): string {
  return new HTMLRewriter()
    .on("*", {
      element(element) {
        const name = element.tagName;
        if (HIDDEN_ELEMENT.test(name)) {
          element.remove();
          return;
        }
        if (SECTION_HEADING.test(name)) {
          element.before(`\n${HEADING}${name}${HEADING}`);
          element.after(`${HEADING_END}\n`);
        } else if (name === "code") {
          element.before(CODE);
        } else if (LINE_ELEMENT.test(name)) {
          element.before("\n");
          // `<br>` has no end tag to write after.
          if (name !== "br") element.after("\n");
          if (name === "li") element.prepend("- ");
        }
        element.removeAndKeepContent();
      },
    })
    // A loose item wraps its first line in a paragraph.
    .on("li > p:first-child", { element: (element) => { element.prepend("- "); } })
    .onDocument({ comments: (comment) => { comment.remove(); } })
    .transform(Bun.markdown.html(markdown.replace(MARKERS, "")))
    // The parser leaves unmatched end tags, which a browser ignores, except
    // that `</p>` and `</br>` still break the line.
    .replace(/<\/([a-z][^\s/<>]*)[^<>]*>/gi, (_tag, name: string) => (/^(?:p|br)$/i.test(name) ? "\n" : ""))
    .replace(/^[\t ]+/gm, "");
}

/** The visible text under each `## Touches` heading. */
function touchesText(body: string): string[] {
  // After the split, each heading is its tag name followed by what comes after it.
  const [, ...parts] = visibleText(body).split(HEADING);
  return parts.flatMap((part, index) => {
    if (index % 2 === 0 || parts[index - 1] !== "h2") return [];
    const [title, text = ""] = part.split(HEADING_END);
    return title.trim().toLowerCase() === "touches" ? [text] : [];
  });
}

/** The `owner/name` of each `Repository:` line in the prose under `## Touches`; empty when the body names none. */
export function declaredRepositories(body = ""): string[] {
  return touchesText(body).flatMap((text) =>
    // A sentence's closing period is not part of the name.
    Array.from(text.matchAll(REPOSITORY_LINE), (match) => match[1].replace(/\.+$/, "")));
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
