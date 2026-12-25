const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

// Minimal DOM shim for testing createElement/textContent-only markdown renderer in Node.
function createFakeDocument() {
  class FakeNode {
    constructor(tag) {
      this.tagName = tag ? tag.toUpperCase() : "#TEXT";
      this.children = [];
      this.childNodes = this.children;
      this.attributes = {};
      this.style = {};
      this.className = "";
      this._text = "";
      this.classList = {
        add: (...cls) => {
          const cur = new Set(this.className.split(/\s+/).filter(Boolean));
          cls.forEach((c) => cur.add(c));
          this.className = [...cur].join(" ");
        },
        remove: (...cls) => {
          const cur = new Set(this.className.split(/\s+/).filter(Boolean));
          cls.forEach((c) => cur.delete(c));
          this.className = [...cur].join(" ");
        },
        contains: (c) => this.className.split(/\s+/).includes(c),
      };
    }
    set textContent(v) {
      this._text = String(v);
      this.children.length = 0;
    }
    get textContent() {
      if (this.tagName === "#TEXT") return this._text;
      if (this.children.length === 0) return this._text;
      return this.children.map((c) => c.textContent).join("");
    }
    get lastElementChild() {
      for (let i = this.children.length - 1; i >= 0; i -= 1) {
        if (this.children[i].tagName !== "#TEXT") return this.children[i];
      }
      return null;
    }
    appendChild(child) {
      this.children.push(child);
      return child;
    }
    append(...items) {
      items.forEach((item) => this.appendChild(item));
    }
    setAttribute(k, v) {
      this.attributes[k] = String(v);
    }
    addEventListener() {}
  }

  return {
    createElement: (tag) => new FakeNode(tag),
    createElementNS: (_ns, tag) => new FakeNode(tag),
    createTextNode: (text) => {
      const n = new FakeNode(null);
      n._text = String(text);
      return n;
    },
  };
}

function findAll(nodes, pred, out = []) {
  for (const n of nodes) {
    if (pred(n)) out.push(n);
    if (n.children) findAll(n.children, pred, out);
  }
  return out;
}

test("markdownNodes renders GFM tables, nested & task lists, callouts, syntax highlighting, and preserves snake_case", async () => {
  global.document = createFakeDocument();
  const mod = await import(
    pathToFileURL(path.resolve(__dirname, "../src/client/chat/markdown.js")).href
  );

  const md = [
    "## Exploration Summary",
    "",
    "> [!WARNING] Low clearance near table",
    "> Keep `nav2_pose` above `0.25m` and avoid **chair_leg_1**.",
    "",
    "| Metric | Value | Status |",
    "| :--- | ---: | :---: |",
    "| Area | `17.25 m²` | **OK** |",
    "| Frontiers | 0 | ~~pending~~ done |",
    "",
    "- [x] Scan `office.wbt`",
    "  - Nested detail with `explore_skill_v2`",
    "- [ ] Return to dock",
    "",
    "```python",
    "def check_pose(nav2_pose: dict) -> bool:",
    "    # verify safe margin",
    "    return nav2_pose['x'] > 0.25",
    "```",
  ].join("\n");

  const nodes = mod.markdownNodes(md);

  // Heading
  const headings = findAll(nodes, (n) => n.tagName === "H4" && n.classList.contains("md-h2"));
  assert.equal(headings.length, 1);
  assert.equal(headings[0].textContent, "Exploration Summary");

  // Callout
  const callouts = findAll(nodes, (n) => n.classList.contains("md-callout-warning"));
  assert.equal(callouts.length, 1);
  assert.match(callouts[0].textContent, /Low clearance near table/);
  assert.match(callouts[0].textContent, /chair_leg_1/);

  // Table with alignment
  const tables = findAll(nodes, (n) => n.tagName === "TABLE");
  assert.equal(tables.length, 1);
  const ths = findAll(tables, (n) => n.tagName === "TH");
  assert.equal(ths.length, 3);
  assert.equal(ths[0].style.textAlign, "left");
  assert.equal(ths[1].style.textAlign, "right");
  assert.equal(ths[2].style.textAlign, "center");
  const dels = findAll(tables, (n) => n.tagName === "DEL");
  assert.equal(dels.length, 1);
  assert.equal(dels[0].textContent, "pending");

  // Nested task list + snake_case preserved (no <em> created from underscores)
  const taskItems = findAll(nodes, (n) => n.classList.contains("md-task-item"));
  assert.equal(taskItems.length, 2);
  const nestedUl = findAll(taskItems, (n) => n.tagName === "UL");
  assert.equal(nestedUl.length, 1);
  assert.match(nestedUl[0].textContent, /explore_skill_v2/);
  const ems = findAll(nodes, (n) => n.tagName === "EM");
  assert.equal(ems.length, 0);

  // Code syntax highlighting
  const kwSpans = findAll(nodes, (n) => n.classList.contains("hl-kw"));
  assert.ok(kwSpans.some((s) => s.textContent === "def"));
  assert.ok(kwSpans.some((s) => s.textContent === "return"));
  const comSpans = findAll(nodes, (n) => n.classList.contains("hl-com"));
  assert.equal(comSpans.length, 1);
  assert.match(comSpans[0].textContent, /verify safe margin/);
  const strSpans = findAll(nodes, (n) => n.classList.contains("hl-str"));
  assert.ok(strSpans.some((s) => s.textContent === "'x'"));
});
