// SPDX-License-Identifier: MulanPSL-2.0
// Rich GitHub Flavored Markdown (GFM) renderer + syntax highlighter for Robonix
// Client assistant replies, modeled after Claude / Codex / DeepSeek Harness.
//
// Security invariant: builds DOM nodes strictly via createElement/textContent
// (never innerHTML on model text), so untrusted model output can never inject
// markup or scripts.

const MD_HEADING = /^(#{1,6})\s+(.*)$/;
const MD_ULIST = /^(\s*)([-*+])\s+(.*)$/;
const MD_OLIST = /^(\s*)(\d+)[.)]\s+(.*)$/;
const MD_TASK = /^\[([ xX])\]\s+(.*)$/;
const MD_RULE = /^\s*(?:(-{3,})|(\*{3,})|(_{3,}))\s*$/;
const MD_FENCE = /^(\s*)(`{3,}|~{3,})\s*([^\s`~]*)?.*$/;
const MD_QUOTE = /^\s*>\s?(.*)$/;
const MD_CALLOUT = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i;
const MD_SAFE_LINK = /^(https?:\/\/|mailto:)/i;
const MD_SAFE_IMAGE = /^(https?:\/\/|data:image\/(?:png|jpeg|jpg|gif|webp);base64,)/i;

const CALLOUT_META = {
  note: {
    label: "Note",
    icon: "M12 16v-4M12 8h.01M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z",
  },
  tip: {
    label: "Tip",
    icon: "M9 18h6M10 22h4M12 2a7 7 0 0 0-4 12.7c.6.5 1 1.3 1 2.3h6c0-1 .4-1.8 1-2.3A7 7 0 0 0 12 2Z",
  },
  important: {
    label: "Important",
    icon: "M12 9v4M12 17h.01M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z",
  },
  warning: {
    label: "Warning",
    icon: "M12 9v4M12 17h.01M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z",
  },
  caution: {
    label: "Caution",
    icon: "M7.86 2h8.28L22 7.86v8.28L16.14 22H7.86L2 16.14V7.86L7.86 2ZM12 8v4M12 16h.01",
  },
};

const LANG_ALIASES = {
  py: "python",
  python3: "python",
  rs: "rust",
  sh: "bash",
  shell: "bash",
  zsh: "bash",
  console: "bash",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  ts: "typescript",
  tsx: "typescript",
  yml: "yaml",
  jsonc: "json",
  "c++": "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  h: "c",
  patch: "diff",
  xml: "html",
  svg: "html",
  protobuf: "proto",
  md: "markdown",
};

const LANG_KEYWORDS = {
  python: new Set([
    "and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del",
    "elif", "else", "except", "finally", "for", "from", "global", "if", "import", "in",
    "is", "lambda", "match", "case", "nonlocal", "not", "or", "pass", "raise", "return",
    "try", "while", "with", "yield",
  ]),
  rust: new Set([
    "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum",
    "extern", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod", "move",
    "mut", "pub", "ref", "return", "self", "Self", "static", "struct", "super", "trait",
    "type", "unsafe", "use", "where", "while",
  ]),
  javascript: new Set([
    "async", "await", "break", "case", "catch", "class", "const", "continue", "debugger",
    "default", "delete", "do", "else", "export", "extends", "finally", "for", "from",
    "function", "if", "import", "in", "instanceof", "let", "new", "of", "return", "static",
    "super", "switch", "this", "throw", "try", "typeof", "var", "void", "while", "yield",
  ]),
  typescript: new Set([
    "abstract", "as", "async", "await", "break", "case", "catch", "class", "const",
    "continue", "declare", "default", "delete", "do", "else", "enum", "export", "extends",
    "finally", "for", "from", "function", "if", "implements", "import", "in", "instanceof",
    "interface", "keyof", "let", "namespace", "new", "of", "private", "protected", "public",
    "readonly", "return", "static", "super", "switch", "this", "throw", "try", "type",
    "typeof", "var", "void", "while", "yield",
  ]),
  bash: new Set([
    "if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while", "until",
    "case", "esac", "function", "select", "local", "export", "unset", "readonly", "return",
    "exit", "source", "set", "shift", "trap", "exec", "eval", "sudo", "cd", "echo", "printf",
  ]),
  c: new Set([
    "auto", "break", "case", "const", "continue", "default", "do", "else", "enum", "extern",
    "for", "goto", "if", "inline", "register", "restrict", "return", "sizeof", "static",
    "struct", "switch", "typedef", "union", "volatile", "while",
  ]),
  cpp: new Set([
    "alignas", "alignof", "auto", "break", "case", "catch", "class", "const", "constexpr",
    "continue", "decltype", "default", "delete", "do", "else", "enum", "explicit", "extern",
    "final", "for", "friend", "if", "inline", "mutable", "namespace", "new", "noexcept",
    "nullptr", "operator", "override", "private", "protected", "public", "return", "sizeof",
    "static", "struct", "switch", "template", "this", "throw", "try", "typedef", "typename",
    "union", "using", "virtual", "volatile", "while",
  ]),
  sql: new Set([
    "SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE",
    "CREATE", "TABLE", "ALTER", "DROP", "JOIN", "LEFT", "RIGHT", "INNER", "OUTER", "ON",
    "GROUP", "BY", "ORDER", "ASC", "DESC", "LIMIT", "OFFSET", "AS", "AND", "OR", "NOT",
    "NULL", "IS", "IN", "EXISTS", "DISTINCT", "HAVING", "UNION", "ALL", "CASE", "WHEN",
    "THEN", "ELSE", "END", "PRIMARY", "KEY", "INDEX", "WITH",
  ]),
  proto: new Set([
    "syntax", "edition", "package", "import", "option", "message", "enum", "service",
    "rpc", "returns", "stream", "repeated", "optional", "required", "oneof", "map",
    "reserved", "extensions", "extend", "public", "weak",
  ]),
};

const LANG_LITERALS = new Set([
  "true", "false", "null", "None", "True", "False", "undefined", "NaN", "Infinity",
  "yes", "no", "on", "off", "Some", "Ok", "Err",
]);

const LANG_TYPES = new Set([
  "bool", "char", "int", "float", "double", "void", "str", "bytes", "list", "dict",
  "set", "tuple", "object", "string", "number", "boolean", "any", "unknown", "never",
  "u8", "u16", "u32", "u64", "u128", "usize", "i8", "i16", "i32", "i64", "i128", "isize",
  "f32", "f64", "String", "Vec", "Option", "Result", "Box", "Arc", "Mutex", "HashMap",
  "BTreeMap", "PathBuf", "Promise", "Array", "Record", "Map", "Set", "int32", "int64",
  "uint32", "uint64", "sint32", "sint64",
]);

function normalizeLang(raw) {
  const cleaned = String(raw || "").trim().toLowerCase();
  return LANG_ALIASES[cleaned] || cleaned;
}

function makeSvg(pathD, size = 13) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", pathD);
  svg.appendChild(path);
  return svg;
}

function appendSpan(parent, cls, text) {
  if (!text) return;
  if (!cls) {
    parent.appendChild(document.createTextNode(text));
    return;
  }
  const span = document.createElement("span");
  span.className = cls;
  span.textContent = text;
  parent.appendChild(span);
}

/// Lightweight, XSS-safe tokenizer that highlights code lines into DOM spans.
export function highlightCodeInto(codeEl, source, rawLang) {
  const lang = normalizeLang(rawLang);
  const text = String(source || "");
  if (!text) return;

  if (lang === "diff") {
    const lines = text.split("\n");
    lines.forEach((line, idx) => {
      let cls = "";
      if (line.startsWith("+++") || line.startsWith("---")) cls = "hl-meta";
      else if (line.startsWith("@@")) cls = "hl-kw";
      else if (line.startsWith("+")) cls = "hl-add";
      else if (line.startsWith("-")) cls = "hl-del";
      appendSpan(codeEl, cls, idx < lines.length - 1 ? `${line}\n` : line);
    });
    return;
  }

  if (lang === "json") {
    const jsonRe =
      /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[{}[\],:]/g;
    let last = 0;
    let m;
    while ((m = jsonRe.exec(text))) {
      if (m.index > last) appendSpan(codeEl, "", text.slice(last, m.index));
      last = jsonRe.lastIndex;
      if (m[1] !== undefined) {
        appendSpan(codeEl, m[2] ? "hl-key" : "hl-str", m[1]);
        if (m[2]) appendSpan(codeEl, "hl-punc", m[2]);
      } else if (m[3] !== undefined) {
        appendSpan(codeEl, "hl-lit", m[3]);
      } else if (/^-?\d/.test(m[0])) {
        appendSpan(codeEl, "hl-num", m[0]);
      } else {
        appendSpan(codeEl, "hl-punc", m[0]);
      }
    }
    if (last < text.length) appendSpan(codeEl, "", text.slice(last));
    return;
  }

  if (lang === "yaml" || lang === "toml") {
    const lines = text.split("\n");
    lines.forEach((line, idx) => {
      const nl = idx < lines.length - 1 ? "\n" : "";
      const commentIdx = findLineComment(line, "#");
      const main = commentIdx >= 0 ? line.slice(0, commentIdx) : line;
      const comment = commentIdx >= 0 ? line.slice(commentIdx) : "";

      if (lang === "toml" && /^\s*\[[^\]]+\]\s*$/.test(main)) {
        appendSpan(codeEl, "hl-type", main);
      } else {
        const kv =
          lang === "yaml"
            ? main.match(/^(\s*(?:-\s+)?)([\w./-]+)(:)(\s*)(.*)$/)
            : main.match(/^(\s*)([\w.-]+)(\s*=\s*)(.*)$/);
        if (kv) {
          appendSpan(codeEl, "", kv[1]);
          appendSpan(codeEl, "hl-key", kv[2]);
          appendSpan(codeEl, "hl-punc", kv[3]);
          if (lang === "yaml") {
            appendSpan(codeEl, "", kv[4]);
            highlightScalarValue(codeEl, kv[5]);
          } else {
            highlightScalarValue(codeEl, kv[4]);
          }
        } else {
          highlightScalarValue(codeEl, main);
        }
      }
      if (comment) appendSpan(codeEl, "hl-com", comment);
      if (nl) appendSpan(codeEl, "", nl);
    });
    return;
  }

  const hashComment = lang === "python" || lang === "bash" || lang === "";
  const slashComment =
    lang === "rust" ||
    lang === "javascript" ||
    lang === "typescript" ||
    lang === "c" ||
    lang === "cpp" ||
    lang === "proto" ||
    lang === "css" ||
    lang === "";
  const dashComment = lang === "sql";
  const keywords = LANG_KEYWORDS[lang] || null;

  const tokenRe =
    /(\/\*[\s\S]*?\*\/|\/\/[^\n]*|#[^\n]*|--[^\n]*|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|\$\{?[A-Za-z_][\w]*\}?|@[A-Za-z_][\w.]*|#\[[^\]]*\]|\b0[xXbBoO][\da-fA-F_]+\b|\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b|--?[A-Za-z][\w-]*|\b[A-Za-z_][\w]*\b)/g;

  let last = 0;
  let m;
  while ((m = tokenRe.exec(text))) {
    const tok = m[0];
    // Respect language-specific comment styles so `#` isn't treated as comment in JS/C++
    if (tok.startsWith("#") && !tok.startsWith("#[") && !hashComment) {
      if (m.index > last) appendSpan(codeEl, "", text.slice(last, m.index));
      appendSpan(codeEl, lang === "c" || lang === "cpp" ? "hl-meta" : "", tok[0]);
      tokenRe.lastIndex = m.index + 1;
      last = m.index + 1;
      continue;
    }
    if ((tok.startsWith("//") || tok.startsWith("/*")) && !slashComment) {
      if (m.index > last) appendSpan(codeEl, "", text.slice(last, m.index));
      appendSpan(codeEl, "", tok.slice(0, 2));
      tokenRe.lastIndex = m.index + 2;
      last = m.index + 2;
      continue;
    }
    if (tok.startsWith("--") && !tok.match(/^--[A-Za-z]/) && !dashComment) {
      if (m.index > last) appendSpan(codeEl, "", text.slice(last, m.index));
      appendSpan(codeEl, "", "--");
      tokenRe.lastIndex = m.index + 2;
      last = m.index + 2;
      continue;
    }

    if (m.index > last) appendSpan(codeEl, "", text.slice(last, m.index));
    last = tokenRe.lastIndex;

    if (
      (tok.startsWith("/*") || tok.startsWith("//")) ||
      (tok.startsWith("#") && !tok.startsWith("#[") && hashComment) ||
      (tok.startsWith("--") && dashComment && !tok.match(/^--[A-Za-z]/))
    ) {
      appendSpan(codeEl, "hl-com", tok);
    } else if (
      tok.startsWith('"') ||
      tok.startsWith("'") ||
      tok.startsWith("`")
    ) {
      appendSpan(codeEl, "hl-str", tok);
    } else if (tok.startsWith("@") || tok.startsWith("#[")) {
      appendSpan(codeEl, "hl-meta", tok);
    } else if (tok.startsWith("$")) {
      appendSpan(codeEl, "hl-key", tok);
    } else if (lang === "bash" && /^--?[A-Za-z]/.test(tok)) {
      appendSpan(codeEl, "hl-key", tok);
    } else if (/^\d/.test(tok)) {
      appendSpan(codeEl, "hl-num", tok);
    } else if (
      keywords &&
      (keywords.has(tok) || (lang === "sql" && keywords.has(tok.toUpperCase())))
    ) {
      appendSpan(codeEl, "hl-kw", tok);
    } else if (LANG_LITERALS.has(tok)) {
      appendSpan(codeEl, "hl-lit", tok);
    } else if (LANG_TYPES.has(tok) || /^[A-Z][A-Za-z0-9_]*$/.test(tok)) {
      appendSpan(codeEl, "hl-type", tok);
    } else if (/^[A-Za-z_][\w]*$/.test(tok) && text[last] === "(") {
      appendSpan(codeEl, "hl-fn", tok);
    } else {
      appendSpan(codeEl, "", tok);
    }
  }
  if (last < text.length) appendSpan(codeEl, "", text.slice(last));
}

function findLineComment(line, marker) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\" && quote === '"') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === marker && (i === 0 || /\s/.test(line[i - 1]))) {
      return i;
    }
  }
  return -1;
}

function highlightScalarValue(parent, value) {
  if (!value) return;
  const re =
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b(?:true|false|null|yes|no|on|off)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[[\]{},])/g;
  let last = 0;
  let m;
  while ((m = re.exec(value))) {
    if (m.index > last) appendSpan(parent, "", value.slice(last, m.index));
    last = re.lastIndex;
    const tok = m[0];
    if (tok.startsWith('"') || tok.startsWith("'")) appendSpan(parent, "hl-str", tok);
    else if (/^-?\d/.test(tok)) appendSpan(parent, "hl-num", tok);
    else if (/^[[\]{},]$/.test(tok)) appendSpan(parent, "hl-punc", tok);
    else appendSpan(parent, "hl-lit", tok);
  }
  if (last < value.length) appendSpan(parent, "", value.slice(last));
}

function splitTableCells(line) {
  let raw = line.trim();
  if (raw.startsWith("|")) raw = raw.slice(1);
  if (raw.endsWith("|") && !raw.endsWith("\\|")) raw = raw.slice(0, -1);
  const cells = [];
  let cur = "";
  let inCode = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "\\" && i + 1 < raw.length && raw[i + 1] === "|") {
      cur += "|";
      i += 1;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function parseTableSeparator(line) {
  if (!line || !line.includes("|") && !line.includes("-")) return null;
  const cells = splitTableCells(line);
  if (!cells.length) return null;
  const aligns = [];
  for (const cell of cells) {
    const trimmed = cell.trim();
    if (!/^:?-{3,}:?$/.test(trimmed)) return null;
    const left = trimmed.startsWith(":");
    const right = trimmed.endsWith(":");
    if (left && right) aligns.push("center");
    else if (right) aligns.push("right");
    else if (left) aligns.push("left");
    else aligns.push("");
  }
  return aligns;
}

function isTableStart(lines, index) {
  if (index + 1 >= lines.length) return false;
  const header = lines[index];
  const sep = lines[index + 1];
  if (!header.includes("|") || !sep.includes("-")) return false;
  const aligns = parseTableSeparator(sep);
  if (!aligns) return false;
  const headerCells = splitTableCells(header);
  return headerCells.length >= 1 && headerCells.length === aligns.length;
}

function buildCodeBlock(lang, codeText, closed, helpers) {
  const t = helpers?.t || ((s) => s);
  const copyText = helpers?.copyText;
  const snippet = document.createElement("div");
  snippet.className = closed ? "code-snippet" : "code-snippet is-streaming";

  const header = document.createElement("header");
  header.className = "code-snippet-header";

  const langSpan = document.createElement("span");
  langSpan.className = "code-lang";
  langSpan.textContent = lang || "text";

  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "code-copy-btn";
  copyBtn.title = t("Copy code");
  copyBtn.appendChild(
    makeSvg("M9 9h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2V11a2 2 0 0 1 2-2ZM5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1", 12),
  );
  const copyLabel = document.createElement("span");
  copyLabel.className = "copy-text";
  copyLabel.textContent = t("Copy");
  copyBtn.appendChild(copyLabel);
  copyBtn.addEventListener("click", () => {
    if (!copyText) return;
    copyText(codeText)
      .then(() => {
        copyLabel.textContent = t("Copied!");
        copyBtn.classList.add("copied");
        setTimeout(() => {
          copyLabel.textContent = t("Copy");
          copyBtn.classList.remove("copied");
        }, 1800);
      })
      .catch(() => {});
  });

  header.append(langSpan, copyBtn);

  const pre = document.createElement("pre");
  const code = document.createElement("code");
  if (lang) code.className = `language-${lang}`;
  highlightCodeInto(code, codeText, lang);
  pre.appendChild(code);

  snippet.append(header, pre);
  return snippet;
}

function buildTable(headerCells, aligns, bodyRows) {
  const wrap = document.createElement("div");
  wrap.className = "md-table-wrap";

  const table = document.createElement("table");
  table.className = "md-table";

  const thead = document.createElement("thead");
  const headTr = document.createElement("tr");
  headerCells.forEach((cell, idx) => {
    const th = document.createElement("th");
    if (aligns[idx]) th.style.textAlign = aligns[idx];
    appendInline(th, cell);
    headTr.appendChild(th);
  });
  thead.appendChild(headTr);
  table.appendChild(thead);

  if (bodyRows.length) {
    const tbody = document.createElement("tbody");
    bodyRows.forEach((row) => {
      const tr = document.createElement("tr");
      for (let idx = 0; idx < headerCells.length; idx += 1) {
        const td = document.createElement("td");
        if (aligns[idx]) td.style.textAlign = aligns[idx];
        appendInline(td, row[idx] ?? "");
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
  }

  wrap.appendChild(table);
  return wrap;
}

function buildBlockquoteOrCallout(quoteLines, helpers) {
  if (quoteLines.length) {
    const calloutMatch = quoteLines[0].trim().match(MD_CALLOUT);
    if (calloutMatch) {
      const kind = calloutMatch[1].toLowerCase();
      const meta = CALLOUT_META[kind] || CALLOUT_META.note;
      const box = document.createElement("div");
      box.className = `md-callout md-callout-${kind}`;

      const title = document.createElement("div");
      title.className = "md-callout-title";
      title.appendChild(makeSvg(meta.icon, 14));
      const label = document.createElement("span");
      label.textContent = calloutMatch[2].trim() || meta.label;
      title.appendChild(label);
      box.appendChild(title);

      const bodyLines = quoteLines.slice(1);
      if (bodyLines.some((l) => l.trim())) {
        const body = document.createElement("div");
        body.className = "md-callout-body";
        markdownNodes(bodyLines.join("\n"), helpers).forEach((n) => body.appendChild(n));
        box.appendChild(body);
      }
      return box;
    }
  }

  const quote = document.createElement("blockquote");
  markdownNodes(quoteLines.join("\n"), helpers).forEach((n) => quote.appendChild(n));
  return quote;
}

function matchListLine(line) {
  const ol = line.match(MD_OLIST);
  if (ol) {
    return {
      ordered: true,
      indent: ol[1].replace(/\t/g, "  ").length,
      start: Number(ol[2]),
      content: ol[3],
    };
  }
  const ul = line.match(MD_ULIST);
  if (ul) {
    return {
      ordered: false,
      indent: ul[1].replace(/\t/g, "  ").length,
      start: 1,
      content: ul[3],
    };
  }
  return null;
}

function parseList(lines, startIndex, baseIndent, ordered, helpers) {
  const list = document.createElement(ordered ? "ol" : "ul");
  let i = startIndex;
  let first = true;
  let hasTasks = false;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      // Look ahead: if next non-empty line continues this list at >= baseIndent, keep going.
      let next = i + 1;
      while (next < lines.length && !lines[next].trim()) next += 1;
      const nextItem = next < lines.length ? matchListLine(lines[next]) : null;
      if (nextItem && nextItem.indent === baseIndent && nextItem.ordered === ordered) {
        i = next;
        continue;
      }
      break;
    }

    const item = matchListLine(line);
    if (!item || item.indent < baseIndent || (item.indent === baseIndent && item.ordered !== ordered)) {
      break;
    }

    if (item.indent > baseIndent) {
      // Nested list directly after previous <li>
      const prevLi = list.lastElementChild;
      const nested = parseList(lines, i, item.indent, item.ordered, helpers);
      if (prevLi) prevLi.appendChild(nested.node);
      else list.appendChild(nested.node);
      i = nested.nextIndex;
      continue;
    }

    if (first && ordered && item.start > 1) {
      list.start = item.start;
    }
    first = false;

    const li = document.createElement("li");
    const taskMatch = !ordered ? item.content.match(MD_TASK) : null;
    if (taskMatch) {
      hasTasks = true;
      li.className = "md-task-item";
      const checked = taskMatch[1].toLowerCase() === "x";
      const box = document.createElement("span");
      box.className = checked ? "md-task-box checked" : "md-task-box";
      box.setAttribute("aria-hidden", "true");
      if (checked) {
        box.appendChild(makeSvg("M20 6 9 17l-5-5", 10));
      }
      const span = document.createElement("span");
      span.className = checked ? "md-task-text checked" : "md-task-text";
      appendInline(span, taskMatch[2]);
      li.append(box, span);
    } else {
      appendInline(li, item.content);
    }

    i += 1;
    // Collect indented continuation lines (non-list text or nested lists).
    while (i < lines.length) {
      const cont = lines[i];
      if (!cont.trim()) break;
      const contItem = matchListLine(cont);
      if (contItem) {
        if (contItem.indent > baseIndent) {
          const nested = parseList(lines, i, contItem.indent, contItem.ordered, helpers);
          li.appendChild(nested.node);
          i = nested.nextIndex;
          continue;
        }
        break;
      }
      const contIndent = cont.match(/^(\s*)/)[1].replace(/\t/g, "  ").length;
      if (contIndent > baseIndent && !MD_FENCE.test(cont) && !MD_HEADING.test(cont) && !MD_QUOTE.test(cont)) {
        li.appendChild(document.createElement("br"));
        appendInline(li, cont.trim());
        i += 1;
        continue;
      }
      break;
    }
    list.appendChild(li);
  }

  if (hasTasks) list.classList.add("md-task-list");
  return { node: list, nextIndex: i };
}

export function markdownNodes(text, helpers = null) {
  const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
  const nodes = [];
  const paragraph = [];
  const flushParagraph = () => {
    if (!paragraph.length) return;
    const el = document.createElement("p");
    appendInline(el, paragraph.join("\n"));
    nodes.push(el);
    paragraph.length = 0;
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    // 1. Fenced code block (``` or ~~~)
    const fence = line.match(MD_FENCE);
    if (fence) {
      flushParagraph();
      const markerChar = fence[2][0];
      const markerLen = fence[2].length;
      const lang = fence[3] || "";
      const closeRe = new RegExp(`^\\s*${markerChar}{${markerLen},}\\s*$`);
      const body = [];
      let closed = false;
      i += 1;
      while (i < lines.length) {
        if (closeRe.test(lines[i])) {
          closed = true;
          i += 1;
          break;
        }
        body.push(lines[i]);
        i += 1;
      }
      nodes.push(buildCodeBlock(lang, body.join("\n"), closed, helpers));
      continue;
    }

    // 2. Blank line
    if (!line.trim()) {
      flushParagraph();
      i += 1;
      continue;
    }

    // 3. Heading (# .. ######)
    const heading = line.match(MD_HEADING);
    if (heading) {
      flushParagraph();
      const level = heading[1].length;
      const el = document.createElement(`h${Math.min(level + 2, 6)}`);
      el.className = `md-h md-h${level}`;
      appendInline(el, heading[2].trim());
      nodes.push(el);
      i += 1;
      continue;
    }

    // 4. Horizontal rule
    if (MD_RULE.test(line)) {
      flushParagraph();
      nodes.push(document.createElement("hr"));
      i += 1;
      continue;
    }

    // 5. GFM Table
    if (isTableStart(lines, i)) {
      flushParagraph();
      const headerCells = splitTableCells(lines[i]);
      const aligns = parseTableSeparator(lines[i + 1]);
      i += 2;
      const bodyRows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        if (MD_FENCE.test(lines[i]) || MD_HEADING.test(lines[i])) break;
        bodyRows.push(splitTableCells(lines[i]));
        i += 1;
      }
      nodes.push(buildTable(headerCells, aligns, bodyRows));
      continue;
    }

    // 6. Blockquote / GFM Callout
    if (MD_QUOTE.test(line)) {
      flushParagraph();
      const body = [];
      while (i < lines.length && MD_QUOTE.test(lines[i])) {
        body.push(lines[i].match(MD_QUOTE)[1]);
        i += 1;
      }
      nodes.push(buildBlockquoteOrCallout(body, helpers));
      continue;
    }

    // 7. Ordered / Unordered / Task / Nested List
    const listItem = matchListLine(line);
    if (listItem) {
      flushParagraph();
      const parsed = parseList(lines, i, listItem.indent, listItem.ordered, helpers);
      nodes.push(parsed.node);
      i = parsed.nextIndex;
      continue;
    }

    // 8. Paragraph text
    paragraph.push(line.trim());
    i += 1;
  }

  flushParagraph();
  return nodes;
}

/// Inline Markdown parser: inline code, bold+italic, bold, italic, strikethrough,
/// images, links, bare autolinks, and line breaks. Intentionally leaves `_`/`__`
/// untouched so snake_case identifiers (`nav2_pose`, `explore_skill`) stay intact.
export function appendInline(parent, text) {
  const pattern =
    /(`+)([\s\S]*?)\1|\*\*\*([\s\S]+?)\*\*\*|\*\*([\s\S]+?)\*\*|~~([\s\S]+?)~~|\*([^*\n]+?)\*|!\[([^\]]*)\]\(([^)\s]+)\)|\[([^\]]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>()]+)|\n/g;
  let last = 0;
  let match;
  while ((match = pattern.exec(text))) {
    if (match.index > last) {
      parent.appendChild(document.createTextNode(text.slice(last, match.index)));
    }
    last = pattern.lastIndex;

    if (match[2] !== undefined) {
      const code = document.createElement("code");
      code.textContent = match[2].trim();
      parent.appendChild(code);
    } else if (match[3] !== undefined) {
      const strong = document.createElement("strong");
      const em = document.createElement("em");
      appendInline(em, match[3]);
      strong.appendChild(em);
      parent.appendChild(strong);
    } else if (match[4] !== undefined) {
      const strong = document.createElement("strong");
      appendInline(strong, match[4]);
      parent.appendChild(strong);
    } else if (match[5] !== undefined) {
      const del = document.createElement("del");
      appendInline(del, match[5]);
      parent.appendChild(del);
    } else if (match[6] !== undefined) {
      const em = document.createElement("em");
      appendInline(em, match[6]);
      parent.appendChild(em);
    } else if (match[8] !== undefined) {
      const src = match[8];
      if (MD_SAFE_IMAGE.test(src)) {
        const img = document.createElement("img");
        img.className = "md-inline-image";
        img.src = src;
        img.alt = match[7] || "";
        img.loading = "lazy";
        parent.appendChild(img);
      } else {
        parent.appendChild(document.createTextNode(match[7] || ""));
      }
    } else if (match[9] !== undefined) {
      const href = match[10];
      if (MD_SAFE_LINK.test(href)) {
        const link = document.createElement("a");
        link.href = href;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        appendInline(link, match[9]);
        parent.appendChild(link);
      } else {
        parent.appendChild(document.createTextNode(match[9]));
      }
    } else if (match[11] !== undefined) {
      // Trim trailing punctuation from bare URLs (e.g., `https://robonix.cn.` -> link + `.`)
      let url = match[11];
      let trailing = "";
      while (/[.,;:!?)]$/.test(url)) {
        trailing = url.slice(-1) + trailing;
        url = url.slice(0, -1);
      }
      const link = document.createElement("a");
      link.href = url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = url;
      parent.appendChild(link);
      if (trailing) parent.appendChild(document.createTextNode(trailing));
    } else {
      parent.appendChild(document.createElement("br"));
    }
  }
  if (last < text.length) {
    parent.appendChild(document.createTextNode(text.slice(last)));
  }
}
