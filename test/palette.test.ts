import { readdirSync, readFileSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** The operator's palette. Every colour in the viewer is one of these or a color-mix() of them. */
const PALETTE = new Set(["#0a0908", "#49111c", "#f2f4f3", "#a9927d", "#5e503f"]);

const NAMED = new Set(
  (
    "aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood " +
    "cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray " +
    "darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen " +
    "darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue " +
    "firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew " +
    "hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan " +
    "lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray " +
    "lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue " +
    "mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred " +
    "midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid " +
    "palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple " +
    "rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue " +
    "slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white " +
    "whitesmoke yellow yellowgreen canvas canvastext linktext visitedtext activetext buttonface buttontext buttonborder " +
    "field fieldtext highlight highlighttext selecteditem selecteditemtext mark marktext graytext accentcolor accentcolortext"
  ).split(" "),
);

const SCANNED = [join("web", "src"), join("web", "index.html"), "assets"];
const TEXT = new Set([".ts", ".tsx", ".css", ".html", ".svg"]);

function files(path: string): string[] {
  const full = join(ROOT, path);
  try {
    return readdirSync(full, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile() && TEXT.has(extname(e.name)))
      .map((e) => relative(ROOT, join(e.parentPath, e.name)));
  } catch {
    return [path];
  }
}

/** Words of a colour value, with custom property names, url() and quoted strings taken out first. */
function words(value: string): string[] {
  return value
    .replace(/--[\w-]+/g, " ")
    .replace(/url\([^)]*\)/g, " ")
    .replace(/(["'`])[^"'`]*\1/g, " ")
    .toLowerCase()
    .split(/[^a-z]+/);
}

const DECLARATION = /([\w-]+)\s*:\s*([^;{}\n]+)/g;
const ATTRIBUTE = /\b(?:fill|stroke|color|stop-color|flood-color|lighting-color|bgcolor)\s*=\s*["']([^"']*)["']/gi;
const STYLE_PROP = /\b(?:color|fill|stroke|background|backgroundColor|borderColor|outlineColor|stopColor|caretColor)\s*:\s*["'`]([^"'`]*)["'`]/g;

function offPalette(path: string, text: string): string[] {
  const found: string[] = [];
  const at = (index: number) => `${path}:${text.slice(0, index).split("\n").length}`;
  for (const m of text.matchAll(/(?<![&\w])#([0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})\b/gi)) {
    if (!PALETTE.has(m[0].toLowerCase())) found.push(`${at(m.index)} ${m[0]}`);
  }
  for (const m of text.matchAll(/\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/gi)) found.push(`${at(m.index)} ${m[0]}`);
  const values: [number, string][] = [];
  if (path.endsWith(".css")) for (const m of text.matchAll(DECLARATION)) values.push([m.index, m[2]!]);
  for (const m of text.matchAll(ATTRIBUTE)) values.push([m.index, m[1]!]);
  for (const m of text.matchAll(/\bstyle\s*=\s*"([^"]*)"/gi)) for (const d of m[1]!.matchAll(DECLARATION)) values.push([m.index, d[2]!]);
  if (/\.tsx?$/.test(path)) for (const m of text.matchAll(STYLE_PROP)) values.push([m.index, m[1]!]);
  for (const [index, value] of values) for (const w of words(value)) if (NAMED.has(w)) found.push(`${at(index)} ${w}`);
  return found;
}

test("the viewer, its page and its icon use only the five palette colours or mixes of them", () => {
  const scanned = SCANNED.flatMap(files);
  expect(scanned).toContain(join("web", "src", "styles.css"));
  expect(scanned).toContain(join("assets", "icon.svg"));
  const found = scanned.flatMap((f) => offPalette(f, readFileSync(join(ROOT, f), "utf8")));
  expect(found).toEqual([]);
});

test("the scan catches each kind of off-palette colour", () => {
  const css = ".a { color: tomato; border: 1px solid #ff0000; background: rgb(1 2 3); fill: color-mix(in srgb, var(--black) 20%, red); }";
  expect(offPalette("x.css", css)).toEqual(["x.css:1 #ff0000", "x.css:1 rgb(", "x.css:1 tomato", "x.css:1 red"]);
  expect(offPalette("x.svg", '<rect fill="white" stroke="#5e503f"/>')).toEqual(["x.svg:1 white"]);
  expect(offPalette("x.tsx", 'const s = { color: "navy" };')).toEqual(["x.tsx:1 navy"]);
  const allowed = ":root { --white-smoke: #f2f4f3; --card: color-mix(in srgb, var(--stone-brown) 18%, var(--black)); color: currentColor; white-space: nowrap; }";
  expect(offPalette("x.css", allowed)).toEqual([]);
});
