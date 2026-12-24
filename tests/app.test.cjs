const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

class FakeClassList {
  add() {}
  remove() {}
  toggle() {}
}

class FakeElement {
  constructor() {
    this.checked = false;
    this.classList = new FakeClassList();
    this.dataset = {};
    this.disabled = false;
    this.hidden = false;
    this.style = {};
    this.textContent = "";
    this.value = "";
    this.children = [];
    this.listeners = new Map();
  }

  addEventListener(type, listener) { this.listeners.set(type, listener); }
  dispatch(type, event = {}) { return this.listeners.get(type)?.(event); }
  append(...children) { this.children.push(...children); }
  focus() {}
  replaceChildren(...children) { this.children = children; }
  setAttribute() {}
}

function createContext(Worker) {
  const elements = new Map();
  const get = (selector) => {
    if (!elements.has(selector)) elements.set(selector, new FakeElement());
    return elements.get(selector);
  };

  get("#clean-zero").checked = true;
  get("#clean-bidi").checked = true;
  get("#clean-space").checked = true;

  const plainTab = new FakeElement();
  plainTab.dataset.source = "plain";
  const htmlTab = new FakeElement();
  htmlTab.dataset.source = "html";

  const document = {
    createDocumentFragment: () => new FakeElement(),
    createElement: () => new FakeElement(),
    createRange: () => ({ selectNodeContents() {} }),
    createTextNode: (text) => ({ textContent: text }),
    execCommand: () => true,
    querySelector: get,
    querySelectorAll: (selector) => {
      if (selector === ".source-tab") return [plainTab, htmlTab];
      if (selector === ".clean-options input") {
        return [get("#clean-zero"), get("#clean-bidi"), get("#clean-replacement"), get("#clean-space"), get("#clean-punct"), get("#clean-lines")];
      }
      return [];
    },
  };

  class FakeDOMParser {
    parseFromString(html) {
      return {
        body: {
          querySelectorAll: () => html.match(/<([a-z][^\s/>]*)\b[^>]*>/gi) || [],
        },
      };
    }
  }

  const context = vm.createContext({
    DOMParser: FakeDOMParser,
    TextDecoder,
    URLSearchParams,
    console,
    Worker,
    document,
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout,
    window: {
      clearTimeout,
      getSelection: () => ({ addRange() {}, removeAllRanges() {} }),
      setTimeout,
    },
  });

  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "core.js"), "utf8"), context);
  const source = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
  vm.runInContext(source, context);
  return { context, elements };
}

function evaluate(context, expression) {
  return JSON.parse(vm.runInContext(`JSON.stringify(${expression})`, context));
}

test("newline ties prefer LF and keep code-point positions through emoji and CRLF", () => {
  const { context } = createContext();
  const findings = evaluate(context, 'analyzeText("😀\\r\\nB\\u2028\\n\\u200B").findings');
  assert.deepEqual(findings.map(({ index, severity }) => [index, severity]), [
    [1, "notice"], [4, "notice"], [5, "structure"], [6, "notice"],
  ]);
  assert.match(findings[0].explanation, / LF /);
});

test("classifies zero-width, NBSP, bidi, punctuation, and CRLF", () => {
  const { context } = createContext();
  const findings = evaluate(
    context,
    `buildFindings(tokenize("A\\u00A0B\\u200BC\\u202ED\\u202C—\\r\\n"))`,
  );

  assert.deepEqual(
    findings.map(({ type, short }) => [type, short]),
    [
      ["space", "NBSP"],
      ["zero", "ZWSP"],
      ["bidi", "RLO"],
      ["bidi", "PDF"],
      ["punct", "EMDASH"],
      ["line", "CRLF"],
    ],
  );
});

test("classifies every supported zero-width format and supplementary Unicode tag", () => {
  const { context } = createContext();
  const findings = evaluate(
    context,
    `buildFindings(tokenize("\\u034F\\u00AD\\u180E\\u200B\\u200C\\u200D\\u2060\\u2061\\u2062\\u2063\\u2064\\uFEFF\\u{E0061}\\u{E007F}"))`,
  );

  assert.deepEqual(findings.map(({ short, code }) => [short, code]), [
    ["CGJ", "U+034F"],
    ["SHY", "U+00AD"],
    ["MVS", "U+180E"],
    ["ZWSP", "U+200B"],
    ["ZWNJ", "U+200C"],
    ["ZWJ", "U+200D"],
    ["WJ", "U+2060"],
    ["FUNC", "U+2061"],
    ["ITIMES", "U+2062"],
    ["ISEP", "U+2063"],
    ["IPLUS", "U+2064"],
    ["BOM", "U+FEFF"],
    ["TAG", "U+E0061"],
    ["TAGEND", "U+E007F"],
  ]);
});

test("AI-copy hint explains possible sources without claiming AI authorship", () => {
  const { context } = createContext();
  const hint = vm.runInContext(
    `buildAiCopyHint(assessFindings(buildFindings(tokenize("AI\\u200B回答\\u2060结束\\u{E0061}"))))`,
    context,
  );

  assert.match(hint, /3 个/);
  assert.match(hint, /肉眼看不见/);
  assert.match(hint, /复制 AI 回答、网页或 PDF/);
  assert.match(hint, /搜索匹配失败、链接失效/);
  assert.match(hint, /先别直接使用/);
  assert.match(hint, /不能证明内容由 AI 生成/);
});

test("legitimate emoji and language joiners do not trigger the AI-copy hint", () => {
  const { context } = createContext();
  const hint = vm.runInContext(
    `buildAiCopyHint(assessFindings(buildFindings(tokenize("emoji\\u200D组合\\u200C文字\\u180E"))))`,
    context,
  );

  assert.equal(hint, "");
});

test("emoji ZWJ keeps the user-facing AI-copy callout hidden", () => {
  const { context, elements } = createContext();
  elements.get("#text-input").value = "开发者 👩‍💻";
  vm.runInContext("analyze()", context);

  assert.equal(elements.get("#origin-hint").hidden, true);
  assert.equal(elements.get("#origin-hint").textContent, "");
});

test("AI-copy hint is visible in the verdict and keeps code-point positions accurate", () => {
  const { context, elements } = createContext();
  elements.get("#text-input").value = "🤖AI\u200B输出\u200B";
  vm.runInContext("analyze()", context);

  assert.equal(elements.get("#origin-hint").hidden, false);
  assert.match(elements.get("#origin-hint").textContent, /2 个/);
  assert.match(elements.get("#origin-hint").textContent, /不能证明内容由 AI 生成/);
  const groups = evaluate(context, "aggregateFindings(state.findings)");
  assert.deepEqual(groups.find(({ short }) => short === "ZWSP").positions, [3, 6]);
});

test("zero-width cleaning removes supplementary Unicode tags and counts each change", () => {
  const { context } = createContext();
  const cleaned = vm.runInContext(`cleanText("A\\u200BB\\u{E0061}C\\u{E007F}")`, context);
  const changes = vm.runInContext(`countPlannedChanges("A\\u200BB\\u{E0061}C\\u{E007F}")`, context);

  assert.equal(cleaned, "ABC");
  assert.equal(changes, 3);
});

test("grades consistent, mixed, and exotic line endings separately", () => {
  const { context } = createContext();
  const consistent = evaluate(
    context,
    `assessFindings(buildFindings(tokenize("A\\r\\nB\\r\\nC")))`,
  );
  const mixed = evaluate(
    context,
    `assessFindings(buildFindings(tokenize("A\\nB\\nC\\r\\nD")))`,
  );
  const exotic = evaluate(
    context,
    `assessFindings(buildFindings(tokenize("A\\u2028B")))`,
  );

  assert.deepEqual(consistent.map(({ severity }) => severity), ["structure", "structure"]);
  assert.deepEqual(mixed.map(({ short, severity }) => [short, severity]), [
    ["LF", "structure"],
    ["LF", "structure"],
    ["CRLF", "notice"],
  ]);
  assert.deepEqual(exotic.map(({ short, severity }) => [short, severity]), [["LS", "notice"]]);
});

test("distinguishes normal typography, contextual characters, and risky controls", () => {
  const { context } = createContext();
  const findings = evaluate(
    context,
    `assessFindings(buildFindings(tokenize("“A”\\u200D\\u202Ename\\u202C\\uFEFF\\uFFFD")))`,
  );

  assert.deepEqual(findings.map(({ short, severity }) => [short, severity]), [
    ["LDQUO", "structure"],
    ["RDQUO", "structure"],
    ["ZWJ", "notice"],
    ["RLO", "risk"],
    ["PDF", "risk"],
    ["BOM", "risk"],
    ["REPL", "risk"],
  ]);

  const replacement = findings.find(({ short }) => short === "REPL");
  assert.equal(replacement.recovery, "无法恢复");
  assert.match(replacement.action, /原来的应用或记事本重新打开/);
});

test("default cleaning removes risky controls and normalizes special spaces", () => {
  const { context } = createContext();
  const cleaned = vm.runInContext(`cleanText("left\\u00A0mid\\u200Bright\\u202E.txt\\u202C—\\r\\n")`, context);

  assert.equal(cleaned, "left midright.txt—\r\n");
});

test("optional punctuation and newline cleaning is deterministic", () => {
  const { context, elements } = createContext();
  elements.get("#clean-punct").checked = true;
  elements.get("#clean-lines").checked = true;

  const cleaned = vm.runInContext(`cleanText("“A” — B…\\r\\nC\\rD")`, context);
  const changes = vm.runInContext(`countPlannedChanges("“A” — B…\\r\\nC\\rD")`, context);

  assert.equal(cleaned, '"A" - B...\nC\nD');
  assert.equal(changes, 6);
});

test("newline cleaning normalizes every diagnosed line separator and counts changes", () => {
  const { context, elements } = createContext();
  const text = "A\r\nB\rC\nD\u0085E\u2028F\u2029G";
  context.sampleText = text;

  assert.equal(vm.runInContext("cleanText(sampleText)", context), text);
  assert.equal(vm.runInContext("countPlannedChanges(sampleText)", context), 0);
  elements.get("#clean-lines").checked = true;

  assert.equal(vm.runInContext("cleanText(sampleText)", context), "A\nB\nC\nD\nE\nF\nG");
  assert.equal(vm.runInContext("countPlannedChanges(sampleText)", context), 5);
});

test("editing pasted text clears unrelated clipboard HTML", () => {
  const { context, elements } = createContext();
  const input = elements.get("#text-input");
  input.dispatch("paste", {
    clipboardData: { getData: () => "<p>original</p>", types: ["text/plain", "text/html"] },
  });
  input.value = "original";
  input.dispatch("input");
  assert.equal(vm.runInContext("state.html", context), "<p>original</p>");

  input.value = "edited";
  input.dispatch("input");
  assert.equal(vm.runInContext("state.html", context), "");
  assert.equal(elements.get("#html-tab-count").hidden, true);
  assert.equal(elements.get("#clipboard-status").textContent, "手动输入");
});

test("a paste without an input event cannot mark a later edit as clipboard content", async () => {
  const { context, elements } = createContext();
  const input = elements.get("#text-input");
  input.dispatch("paste", {
    clipboardData: { getData: () => "<p>original</p>", types: ["text/html"] },
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
  input.value = "typed later";
  input.dispatch("input");

  assert.equal(vm.runInContext("state.html", context), "");
  assert.equal(elements.get("#clipboard-status").textContent, "手动输入");
});

test("copy reports success when the clipboard API is unavailable but fallback works", async () => {
  const { context, elements } = createContext();
  context.navigator.clipboard = undefined;
  elements.get("#text-input").value = "copy me";
  vm.runInContext("analyze()", context);
  await elements.get("#copy-button").dispatch("click");

  assert.equal(elements.get("#copy-label").textContent, "已复制");
  assert.equal(elements.get("#toast").textContent, "清理后的文本已复制");
});

test("copy failure never reports success when both clipboard paths fail", async () => {
  for (const fallback of [() => false, () => { throw new Error("unsupported"); }]) {
    const { context, elements } = createContext();
    context.navigator.clipboard.writeText = async () => { throw new Error("permission denied"); };
    context.document.execCommand = fallback;
    elements.get("#text-input").value = "copy me";
    vm.runInContext("analyze()", context);
    await elements.get("#copy-button").dispatch("click");

    assert.equal(elements.get("#copy-label").textContent, "复制清理后的文本");
    assert.match(elements.get("#toast").textContent, /复制失败/);
  }
});

test("replacement character deletion is explicit and cannot imply recovery", () => {
  const { context, elements } = createContext();
  elements.get("#clean-replacement").checked = true;
  const cleaned = vm.runInContext(`cleanText("传输失败\\uFFFD，继续")`, context);
  const changes = vm.runInContext(`countPlannedChanges("传输失败\\uFFFD，继续")`, context);

  assert.equal(cleaned, "传输失败，继续");
  assert.equal(changes, 1);
});

test("replacement character produces a concrete unrecoverable verdict", () => {
  const { context, elements } = createContext();
  elements.get("#text-input").value = "运行失败\u2060\uFFFD";
  vm.runInContext("analyze()", context);

  assert.equal(elements.get("#verdict-title").textContent, "原字符已经丢失");
  assert.match(elements.get("#verdict-copy").textContent, /原来的应用或记事本重新打开/);
  assert.equal(elements.get("#issue-count").textContent, 2);
});

test("HTML tag counter reports clipboard markup", () => {
  const { context } = createContext();
  const count = vm.runInContext(`countHtmlTags("<p>Hello <strong>world</strong><span hidden>x</span></p>")`, context);
  assert.equal(count, 3);
});

test("flags mixed-script homoglyphs in domains without accusing normal Cyrillic text", () => {
  const { context } = createContext();
  const suspicious = evaluate(
    context,
    `assessFindings(buildFindings(tokenize("https://\u0440\u0430ypal.com/login")))`,
  );
  const normal = evaluate(
    context,
    `assessFindings(buildFindings(tokenize("Привет мир")))`,
  );

  assert.deepEqual(suspicious.map(({ type, skeleton, severity }) => [type, skeleton, severity]), [
    ["homoglyph", "p", "risk"],
    ["homoglyph", "a", "risk"],
  ]);
  assert.equal(normal.filter(({ type }) => type === "homoglyph").length, 0);
});

test("homoglyph runs keep boundaries, script order, and Unicode positions", () => {
  const { context } = createContext();
  const cases = [
    ["aа", [[1, "aа", ["Latin", "Cyrillic"]]]],
    ["аa", [[0, "аa", ["Cyrillic", "Latin"]]]],
    ["αа", [[1, "αа", ["Greek", "Cyrillic"]]]],
    ["а._:@/\\-9a", [[0, "а._:@/\\-9a", ["Cyrillic", "Latin"]]]],
    ["a а\na а\u200Ba а\u0301a а中a", []],
    ["😀\r\naа!οx", [[4, "aа", ["Latin", "Cyrillic"]], [6, "οx", ["Greek", "Latin"]]]],
    ["а-a а а\r\na", [[0, "а-a", ["Cyrillic", "Latin"]]]],
  ];

  for (const [text, expected] of cases) {
    context.runText = text;
    const findings = evaluate(context,
      `buildFindings(tokenize(runText)).filter(({ type }) => type === "homoglyph")
        .map(({ index, run, mixedScripts }) => [index, run, mixedScripts])`);
    assert.deepEqual(findings, expected, JSON.stringify(text));
  }
});

test("homoglyph annotation preserves an existing finding", () => {
  const { context } = createContext();
  const result = evaluate(context, `(() => {
    const original = { type: "existing", short: "KEEP" };
    const tokens = [{ value: "а", index: 0, finding: original }, { value: "a", index: 1, finding: null }];
    annotateHomoglyphs(tokens);
    return { preserved: tokens[0].finding === original, finding: tokens[0].finding, other: tokens[1].finding };
  })()`);
  assert.deepEqual(result, { preserved: true, finding: { type: "existing", short: "KEEP" }, other: null });
});

test("long mixed-script runs require linear work instead of rescanning per candidate", () => {
  const { context } = createContext();
  vm.runInContext(`
    const originalRunCheck = isSpoofRunCharacter;
    const originalScriptCheck = characterScript;
    let runChecks = 0;
    let scriptChecks = 0;
    isSpoofRunCharacter = (value) => { runChecks += 1; return originalRunCheck(value); };
    characterScript = (value) => { scriptChecks += 1; return originalScriptCheck(value); };
  `, context);

  for (const size of [2000, 4000, 8000, 16000]) {
    context.runSize = size;
    // The timeout is a guard for a regression; operation counts make the linear
    // bound independent of CI speed. Do not serialize every repeated run string.
    const stats = JSON.parse(vm.runInContext(`JSON.stringify((() => {
      runChecks = 0;
      scriptChecks = 0;
      const tokens = tokenize("aа".repeat(runSize / 2));
      const findings = buildFindings(tokens);
      return { runChecks, scriptChecks, count: findings.length,
        lastIndex: findings.at(-1).index, runLength: findings[0].run.length };
    })())`, context, { timeout: 5000 }));
    assert.ok(stats.runChecks <= size * 2, `${size} characters: ${stats.runChecks} run checks`);
    assert.ok(stats.scriptChecks <= size, `${size} characters: ${stats.scriptChecks} script checks`);
    assert.equal(stats.count, size / 2);
    assert.equal(stats.lastIndex, size - 1);
    assert.equal(stats.runLength, size);
  }
});

test("x-ray DOM preview stays bounded while scanning and exporting the full text", () => {
  const { context, elements } = createContext();
  const limit = vm.runInContext("MAX_XRAY_TOKENS", context);
  elements.get("#text-input").value = "\u200B".repeat(limit + 1);
  vm.runInContext("analyze()", context);

  const children = elements.get("#xray-output").children[0].children;
  assert.equal(children.filter(({ className = "" }) => className.startsWith("xray-token ")).length, limit);
  assert.match(children.at(-1).textContent, /已截断预览/);
  assert.match(children.at(-1).textContent, /仍包含全文/);
  assert.equal(Number(elements.get("#issue-count").textContent), limit + 1);
  assert.equal(vm.runInContext("state.findings.at(-1).index", context), limit);
  const report = vm.runInContext("buildReportXray(state.tokens)", context);
  assert.equal((report.match(/class="token (?:risk|notice)"/g) || []).length, limit + 1);
});

test("decodes UTF-8 and BOM-marked UTF-16 files while preserving the BOM for inspection", () => {
  const { context } = createContext();
  const utf8 = vm.runInContext(
    `decodeTextBuffer(new Uint8Array([0xEF, 0xBB, 0xBF, 0x41]).buffer)`,
    context,
  );
  const utf16 = vm.runInContext(
    `decodeTextBuffer(new Uint8Array([0xFF, 0xFE, 0x41, 0x00]).buffer)`,
    context,
  );

  assert.equal(utf8, "\uFEFFA");
  assert.equal(utf16, "\uFEFFA");
});

test("loads an accepted local text file into the analyzer without a network step", async () => {
  const { context, elements } = createContext();
  context.testFile = {
    name: "audit.txt",
    type: "text/plain",
    size: 5,
    arrayBuffer: async () => new Uint8Array([0x68, 0x65, 0x6C, 0x6C, 0x6F]).buffer,
  };

  await vm.runInContext("loadTextFile(testFile)", context);

  assert.equal(elements.get("#text-input").value, "hello");
  assert.match(elements.get("#clipboard-status").textContent, /本地文件 · audit\.txt/);
  assert.equal(vm.runInContext("state.source.kind", context), "file");
});

test("standalone HTML report escapes scanned text and includes findings", () => {
  const { context, elements } = createContext();
  elements.get("#text-input").value = '<script>alert("x")</script> https://\u0440\u0430ypal.com';
  vm.runInContext("analyze()", context);
  const report = vm.runInContext(`buildReportHtml(new Date("2026-08-30T00:00:00Z"))`, context);

  assert.match(report, /Content-Security-Policy/);
  assert.match(report, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;/);
  assert.doesNotMatch(report, /<script>/);
  assert.match(report, /≈p/);
  assert.match(report, /冒牌字母/);
  assert.match(report, /分享前请确认其中没有密码、密钥、个人信息/);
});

test("input UI exposes local file drop and report export controls", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");

  assert.match(html, /id="file-input"[^>]+type="file"/s);
  assert.match(html, /id="file-drop-overlay"/);
  assert.match(html, /id="report-button"[^>]+disabled/);
  assert.match(html, /网页报告 · 可保存分享/);
});

test("destructive cleaning choices are disabled by default in the interface", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
  for (const id of ["clean-zero", "clean-bidi", "clean-replacement", "clean-space", "clean-punct", "clean-lines"]) {
    const tag = html.match(new RegExp(`<input[^>]+id="${id}"[^>]*>`))?.[0];
    assert.ok(tag, `${id} exists`);
    assert.doesNotMatch(tag, /\schecked(?:\s|\/>)/);
  }
});

test("Chinese hero title uses two non-breaking layout lines", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
  const lines = html.match(/class="hero-title-line(?: hero-title-accent)?"/g) || [];

  assert.equal(lines.length, 2);
  assert.match(html, /hero-title-line">让不可见字符<\/span>/);
  assert.match(html, /hero-title-line hero-title-accent">留下指纹。<\/span>/);
});

test("empty HTML count badge remains hidden", () => {
  const css = fs.readFileSync(path.join(__dirname, "..", "styles.css"), "utf8");
  assert.match(css, /\.source-tab-count\[hidden\]\s*\{\s*display:\s*none;/);
});

test("clipboard format switch has structured labels and an integrated focus state", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
  const css = fs.readFileSync(path.join(__dirname, "..", "styles.css"), "utf8");

  assert.match(html, /source-tab-label">纯文本<\/span>\s*<small>text\/plain<\/small>/);
  assert.match(html, /source-tab-label">HTML 源码<\/span>\s*<small>text\/html<\/small>/);
  assert.match(css, /\.source-tab\.is-active\s*\{[^}]*background:\s*var\(--blue\)/s);
  assert.match(css, /\.source-tab:focus-visible\s*\{[^}]*outline:\s*0/s);
});

test("severity colors stay consistent across x-ray tokens, legend, and findings", () => {
  const css = fs.readFileSync(path.join(__dirname, "..", "styles.css"), "utf8");

  for (const severity of ["risk", "notice", "structure"]) {
    assert.match(css, new RegExp(`\\.xray-token\\.severity-${severity}\\s*\\{[^}]*var\\(--severity-${severity}\\)`, "s"));
    assert.match(css, new RegExp(`\\.legend-${severity}\\s*\\{[^}]*var\\(--severity-${severity}\\)`, "s"));
  }
  assert.doesNotMatch(css, /\.xray-token\.type-(?:zero|space|bidi|punct|unknown)\s*\{[^}]*background:/s);
});

test("problem sample tells a coherent high-stakes AI-copy scenario", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
  assert.match(source, /先别直接使用：这段内容从 AI 回答复制而来/);
  assert.match(source, /却藏着\\u200B肉眼看不见的字符/);
  assert.match(source, /一个字符已经丢失\\u2060\\uFFFD/);
  assert.match(source, /可疑文件：src\/\\u202Etxt\.exe\\u202C/);
});

test("deployed CSS and JavaScript URLs carry the same cache-busting version", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
  const styleVersion = html.match(/styles\.css\?v=([^"']+)/)?.[1];
  const scriptVersion = html.match(/app\.js\?v=([^"']+)/)?.[1];

  assert.ok(styleVersion);
  assert.equal(scriptVersion, styleVersion);
  assert.equal(html.match(/core\.js\?v=([^"']+)/)?.[1], styleVersion);
  assert.ok(html.indexOf('src="core.js') < html.indexOf('src="app.js'));
});

test("background detection cancels stale work and cannot overwrite newer input", () => {
  const workers = [];
  class FakeWorker {
    constructor() { workers.push(this); }
    postMessage(data) { this.request = data; }
    terminate() { this.terminated = true; }
  }
  const { context, elements } = createContext(FakeWorker);
  elements.get("#text-input").value = "a".repeat(20000) + "\u202E";
  vm.runInContext("analyze()", context);
  assert.equal(workers.length, 1);
  assert.equal(elements.get("#copy-button").disabled, true);
  assert.equal(elements.get("#report-button").disabled, true);

  elements.get("#text-input").value = "a".repeat(20000) + "\u200B";
  vm.runInContext("analyze()", context);
  assert.equal(workers[0].terminated, true);
  const core = require("../core.js");
  workers[0].onmessage({ data: { id: workers[0].request.id, ...core.analyzeText(workers[0].request.text) } });
  assert.equal(evaluate(context, "state.findings.length"), 0);
  workers[1].onmessage({ data: { id: workers[1].request.id, ...core.analyzeText(workers[1].request.text) } });
  assert.equal(evaluate(context, "state.findings.at(-1).code"), "U+200B");
  assert.equal(elements.get("#report-button").disabled, false);
  assert.equal(workers[1].terminated, true);
});

test("Worker startup failures fall back to the same local engine", () => {
  class BlockedWorker { constructor() { throw new Error("file origin policy"); } }
  const { context, elements } = createContext(BlockedWorker);
  elements.get("#text-input").value = "a".repeat(20000) + "\u202E";
  vm.runInContext("analyze()", context);
  assert.equal(evaluate(context, "state.findings.at(-1).code"), "U+202E");
  assert.equal(elements.get("#report-button").disabled, false);
});

test("browser extension uses Manifest V3 with narrow local-only permissions", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "manifest.json"), "utf8"));
  const background = fs.readFileSync(path.join(__dirname, "..", "extension", "background.js"), "utf8");

  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.permissions.sort(), ["contextMenus", "storage"]);
  assert.equal(manifest.host_permissions, undefined);
  assert.equal(manifest.action.default_popup, undefined);
  assert.match(background, /contexts:\s*\["selection"\]/);
  assert.match(background, /chrome\.storage\.session/);
  assert.doesNotMatch(JSON.stringify(manifest), /clipboardRead|clipboardWrite|<all_urls>|activeTab|tabs/);
});

test("extension toolbar and selection menu open the local scanner", async () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "extension", "background.js"), "utf8");
  const listeners = {};
  const menus = [];
  const opened = [];
  const stored = [];
  const chrome = {
    runtime: {
      getURL: (file) => `chrome-extension://paste-xray/${file}`,
      onInstalled: { addListener: (listener) => { listeners.installed = listener; } },
    },
    action: { onClicked: { addListener: (listener) => { listeners.action = listener; } } },
    contextMenus: {
      removeAll: async () => {},
      create: (menu) => menus.push(menu),
      onClicked: { addListener: (listener) => { listeners.menu = listener; } },
    },
    storage: { session: { set: async (value) => stored.push(value) } },
    tabs: { create: async (options) => opened.push(options) },
  };

  vm.runInNewContext(source, { chrome, crypto: { randomUUID: () => "unit-scan" }, Date, Math });

  listeners.installed();
  listeners.action();
  listeners.menu({ menuItemId: "paste-xray-scan-selection", selectionText: "https://раypal.com" });
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual([...menus[0].contexts], ["selection"]);
  assert.equal(opened[0].url, "chrome-extension://paste-xray/index.html#top");
  assert.equal(stored[0]["paste_xray_unit-scan"].text, "https://раypal.com");
  assert.equal(
    opened[1].url,
    "chrome-extension://paste-xray/index.html?scan=paste_xray_unit-scan#top",
  );
});

test("right-click selection is loaded once and removed from extension memory", async () => {
  const { context, elements } = createContext();
  const removed = [];
  const replaced = [];

  context.chrome = {
    storage: {
      session: {
        get: async (key) => ({
          [key]: { text: "https://раypal.com/verify", truncated: false },
        }),
        remove: async (key) => removed.push(key),
      },
    },
  };
  context.location = { search: "?scan=selection-1", pathname: "/index.html", hash: "#top" };
  context.history = { replaceState: (...args) => replaced.push(args) };

  await vm.runInContext("loadExtensionSelection()", context);

  assert.equal(elements.get("#text-input").value, "https://раypal.com/verify");
  assert.equal(elements.get("#clipboard-status").textContent, "已载入网页选中文字");
  assert.deepEqual(removed, ["selection-1"]);
  assert.equal(replaced.length, 1);
  assert.equal(vm.runInContext("state.source.kind", context), "extension");
  assert.ok(Number(elements.get("#issue-count").textContent) > 0);
});
