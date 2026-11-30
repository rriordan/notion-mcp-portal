/**
 * Compact a Notion API response for a model: drop what carries no information and collapse
 * verbose shapes to their value. Pass format: "raw" to notion_request to skip this.
 *
 *  - null fields, request_id, property ids, and in_trash/is_archived/is_locked/archived when false
 *  - rich-text arrays -> plain text (links as [text](url), inline code as `text`)
 *  - { object: "user", id } -> id
 *  - select/status/multi_select options { id, name, color } -> name
 *  - Notion-hosted files { type: "file", file: { url, expiry_time } } -> file: a short marker. The signed
 *    link expires hourly and is long; sibling keys (name, caption) stay. External and file_upload
 *    objects are left as they are. Use format raw for the link.
 */
export const FILE_MARKER = "Notion-hosted file; signed link left out (expires hourly). Use format raw for the link.";
const DROP_KEYS = new Set(["request_id"]);
const FALSE_FLAGS = new Set(["in_trash", "is_archived", "is_locked", "archived"]);
const RICH_TEXT_KEYS = new Set(["title", "rich_text", "caption", "description"]);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

function isRichText(v: unknown): v is Obj[] {
  return Array.isArray(v) && v.length > 0 && v.every((x) => isObj(x) && typeof x.plain_text === "string" && "type" in x);
}

/**
 * Wrap text as a Markdown code span, CommonMark-style: a fence longer than any backtick run inside,
 * and a space of padding when the text has backticks, starts or ends with one, or starts and ends
 * with a space (the renderer strips one padding space from each end, not the text's own).
 */
function codeSpan(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  const pad = longest > 0 || (text.startsWith(" ") && text.endsWith(" ") && text.trim() !== "");
  return pad ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

/** A text span marked code (equations and mentions keep their plain text even when marked). */
function isCode(x: Obj): boolean {
  return x.type === "text" && isObj(x.annotations) && x.annotations.code === true;
}

/**
 * Rich-text spans as text: a text span marked code becomes `text` (other annotations are dropped).
 * Adjacent code spans with the same link are joined into one code span, since two fences that touch
 * would read as one. With `links`, a linked span is [text](url); without, links are left out.
 */
export function spansToText(items: Obj[], links: boolean): string {
  let out = "";
  let code: { text: string; href: string | undefined } | undefined;
  const flush = () => {
    if (!code) return;
    const c = codeSpan(code.text);
    out += code.href !== undefined ? `[${c}](${code.href})` : c;
    code = undefined;
  };
  for (const x of items) {
    const text = typeof x.plain_text === "string" ? x.plain_text : "";
    const href = links && typeof x.href === "string" ? x.href : undefined;
    if (isCode(x) && text !== "") {
      if (code && code.href === href) code.text += text;
      else {
        flush();
        code = { text, href };
      }
      continue;
    }
    flush();
    out += href !== undefined ? `[${text}](${href})` : text;
  }
  flush();
  return out;
}

function richTextToString(items: Obj[]): string {
  return spansToText(items, true);
}

function isOption(v: Obj): boolean {
  return typeof v.name === "string" && "color" in v && Object.keys(v).every((k) => ["id", "name", "color", "description"].includes(k));
}

function isBareUser(v: Obj): boolean {
  return v.object === "user" && Object.keys(v).every((k) => k === "object" || k === "id");
}

/** A Notion-hosted file object: { type: "file", file: { url, expiry_time } }. */
function isHostedFile(v: Obj): boolean {
  return v.type === "file" && isObj(v.file) && typeof v.file.url === "string";
}

export function compactNotion(value: unknown): unknown {
  if (Array.isArray(value)) {
    if (isRichText(value)) return richTextToString(value);
    return value.map((v) => compactNotion(v));
  }
  if (!isObj(value)) return value;
  if (isBareUser(value)) return value.id;
  if (isOption(value)) return value.name;

  const hosted = isHostedFile(value);
  const out: Obj = {};
  for (const [key, v] of Object.entries(value)) {
    if (v === null || DROP_KEYS.has(key)) continue;
    if (hosted && key === "file") {
      out[key] = FILE_MARKER;
      continue;
    }
    if (FALSE_FLAGS.has(key) && v === false) continue;
    if (key === "properties" && isObj(v)) {
      // Each property drops its id (an opaque short code); names identify properties.
      out[key] = Object.fromEntries(
        Object.entries(v).map(([name, prop]) => {
          const p = compactNotion(prop);
          if (isObj(p)) delete p.id;
          return [name, p];
        }),
      );
      continue;
    }
    if (RICH_TEXT_KEYS.has(key) && Array.isArray(v) && v.length === 0) {
      out[key] = "";
      continue;
    }
    out[key] = compactNotion(v);
  }
  return out;
}

const BLOCK_CHILDREN = /^\/v1\/blocks\/([^/]+)\/children\/?$/;

/** Block children return one level per call; point the model at the Markdown endpoint, which returns the whole page. */
export function withHint(method: string, path: string, data: unknown): unknown {
  const m = method === "GET" ? BLOCK_CHILDREN.exec(path) : null;
  if (!m || !isObj(data)) return data;
  return {
    hint: `This is one level of blocks. GET /v1/pages/${m[1]}/markdown returns the whole page, nested blocks included, in one call.`,
    ...data,
  };
}
