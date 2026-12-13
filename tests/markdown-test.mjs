import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { escapeMarkdownTableCell, normalizeLineEndings } from "../scripts/lib/verification.mjs";

test("shared Markdown helpers and documentation internal links/anchors are valid", () => {
  assert.equal(escapeMarkdownTableCell("plain"), "plain");
  assert.equal(escapeMarkdownTableCell("a|b"), "a\\|b");
  assert.equal(escapeMarkdownTableCell("a\\b|c"), "a\\\\b\\|c");
  assert.equal(normalizeLineEndings("a\r\nb\r\n"), "a\nb\n");

  const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const docsDir = join(root, "docs");
  const docFiles = walkMarkdown(docsDir);
  const rootDocs = ["README.md", "SECURITY.md", "CONTRIBUTING.md", "CHANGELOG.md", "AGENTS.md"]
    .map((name) => join(root, name))
    .filter((file) => existsSync(file));

  const allDocs = [...docFiles, ...rootDocs];
  const headingSlugs = new Map(allDocs.map((file) => [file, headingSlugsFor(readFileSync(file, "utf8"))]));
  let totalLinksChecked = 0;

  for (const file of allDocs) {
    const content = readFileSync(file, "utf8");
    assert(content.length > 0, `empty documentation file: ${relative(root, file)}`);
    assert(content.endsWith("\n"), `documentation file missing trailing newline: ${relative(root, file)}`);
    if (process.platform !== "win32") {
      assert(!/\r/.test(content), `documentation file contains CRLF: ${relative(root, file)}`);
    }

    for (const match of content.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
      const rawTarget = match[1].trim();
      if (!rawTarget || rawTarget.startsWith("#") || rawTarget.startsWith("http://") || rawTarget.startsWith("https://") || rawTarget.startsWith("mailto:")) {
        continue;
      }
      const [rawPath, rawFragment] = rawTarget.split("#", 2);
      if (!rawPath) continue;
      const resolvedPath = resolve(dirname(file), decodeURI(rawPath));
      assert(existsSync(resolvedPath), `broken documentation link in ${relative(root, file)}: ${rawTarget} -> ${relative(root, resolvedPath)}`);
      if (rawFragment && resolvedPath.endsWith(".md")) {
        const slugs = headingSlugs.get(resolvedPath) || headingSlugsFor(readFileSync(resolvedPath, "utf8"));
        assert(slugs.has(decodeURIComponent(rawFragment)), `broken documentation anchor in ${relative(root, file)}: ${rawTarget}`);
      }
      totalLinksChecked += 1;
    }
  }
  assert.ok(totalLinksChecked > 0);
});

function walkMarkdown(directory) {
  return readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) => entry.isDirectory()
      ? walkMarkdown(join(directory, entry.name))
      : entry.name.endsWith(".md") ? [join(directory, entry.name)] : [])
    .sort();
}

function headingSlugsFor(content) {
  const slugs = new Set();
  for (const line of content.split("\n")) {
    const match = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (!match) continue;
    const slug = match[1]
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s-]/gu, "")
      .replace(/\s+/g, "-");
    if (slug) slugs.add(slug);
  }
  return slugs;
}

// The changelog describes commands at their historical revisions. Literal
// placeholders such as "npm run <name>" do not declare an executable target.
function unknownNpmCommands(text, scripts) {
  const names = text.matchAll(/\bnpm[ \t]+run(?:-script)?[ \t]+([\w][\w.:-]*[\w-]|\w)\b/g);
  return [...new Set([...names].map((entry) => entry[1]).filter((name) => !Object.hasOwn(scripts, name)))];
}

test("current Markdown npm run commands name actual package scripts", () => {
  const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const { scripts } = JSON.parse(readFileSync(join(root, "package.json")));
  assert.deepEqual(unknownNpmCommands("npm run <name>\nnpm run check -- --flag\nnpm run vanished:test.\nnpm run constructor", scripts),
    ["vanished:test", "constructor"]);
  for (const file of [...walkMarkdown(join(root, "docs")), ...readdirSync(root)
    .filter((name) => name.endsWith(".md") && name !== "CHANGELOG.md").map((name) => join(root, name))]) {
    assert.deepEqual(unknownNpmCommands(readFileSync(file, "utf8"), scripts), [], relative(root, file));
  }
  const guide = readFileSync(join(root, "docs", "TESTING.md"), "utf8");
  for (const [, name] of guide.matchAll(/`((?:test:[\w-]+|[\w:-]+:test))`/g)) {
    assert.ok(Object.hasOwn(scripts, name), `stale testing guide entry: ${name}`);
  }
});
