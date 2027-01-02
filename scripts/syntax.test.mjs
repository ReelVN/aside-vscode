import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import textmate from "vscode-textmate";
import oniguruma from "vscode-oniguruma";

const require = createRequire(import.meta.url);
const wasm = await readFile(require.resolve("vscode-oniguruma/release/onig.wasm"));
await oniguruma.loadWASM(wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength));
const registry = new textmate.Registry({
    onigLib: Promise.resolve({
        createOnigScanner: patterns => new oniguruma.OnigScanner(patterns),
        createOnigString: value => new oniguruma.OnigString(value),
    }),
    loadGrammar: async scope => scope === "source.aside"
        ? textmate.parseRawGrammar(await readFile("syntaxes/aside.tmLanguage.json", "utf8"), "aside.tmLanguage.json")
        : null,
});
const grammar = await registry.loadGrammar("source.aside");
assert.ok(grammar);

function tokens(source) {
    let state = textmate.INITIAL;
    return source.split("\n").map(line => {
        const result = grammar.tokenizeLine(line, state);
        state = result.ruleStack;
        return result.tokens.map(token => ({ ...token, text: line.slice(token.startIndex, token.endIndex) }));
    });
}

function expectScope(line, value, scope) {
    const result = tokens(line)[0];
    const start = line.indexOf(value);
    assert.ok(start >= 0, `Missing fixture text: ${value}`);
    for (let index = start; index < start + value.length; index++) {
        const token = result.find(token => token.startIndex <= index && index < token.endIndex);
        assert.ok(token?.scopes.includes(scope), `${JSON.stringify(value)} needs ${scope}; got ${JSON.stringify(token)}`);
    }
}

test("incomplete declarations, ordinary variables and Unicode identifiers receive scopes", () => {
    for (const keyword of ["fn", "class", "enum"]) expectScope(keyword, keyword, "storage.type.aside");
    for (const name of ["value", "角色", "cafe\u0301", "𐐀名", "class·name", "class角色", "if_name", "type", "Map", "table"]) {
        expectScope(`let ${name} = other;`, name, "variable.other.readwrite.aside");
    }
    expectScope("fn 计算(café: int) { café }", "计算", "entity.name.function.aside");
    expectScope("class 角色 {", "角色", "entity.name.type.aside");
    expectScope("pub enum 操作 {", "操作", "entity.name.type.aside");
    expectScope("pub type 状态 = {active: bool};", "状态", "entity.name.type.aside");
    expectScope("let value = class {};", "class", "storage.type.aside");
    expectScope("let callback: fn(int) -> int;", "fn", "storage.type.aside");
});

test("all language keywords, built-in annotations and literal forms are highlighted", () => {
    const groups = {
        "keyword.control.aside": "if else while for in loop match is await return break continue throw yield try catch finally",
        "storage.modifier.aside": "let mut async gen static pub use as",
        "storage.type.aside": "fn class enum any bool int float string bytes array dict tuple closure future generator text_buffer byte_buffer set range iterator thread weakref instance binding",
        "constant.language.aside": "true false null",
        "variable.language.aside": "self super",
        "constant.numeric.aside": "0 42 1_000 0xff 0XFF 0b101 0B101 0o77 0O77 1.25 1e3 1.25e-3",
    };
    for (const [scope, values] of Object.entries(groups)) {
        for (const value of values.split(" ")) expectScope(value, value, scope);
    }
    expectScope("0..=10", "0", "constant.numeric.aside");
    expectScope("0..=10", "..=", "keyword.operator.aside");
    expectScope("0..=10", "10", "constant.numeric.aside");
});

test("members, optional calls, named arguments and every operator keep useful roles", () => {
    expectScope("player.积分", "积分", "variable.other.property.aside");
    expectScope("player?.show?()", "show", "entity.name.function.member.aside");
    expectScope("callback?()", "callback", "entity.name.function.aside");
    expectScope("text(value: score)", "value", "variable.parameter.aside");
    expectScope("type Choice = { key: string, subtitle?: string };", "subtitle", "variable.parameter.aside");
    expectScope("type Choice = { key: string, subtitle?: string };", "?", "keyword.operator.aside");
    expectScope("type Choice = { badge ?: int };", "badge", "variable.parameter.aside");
    expectScope("type Choice = { badge ?: int };", "?", "keyword.operator.aside");
    for (const operator of ["...", "..", "..=", "::", "->", "=>", "+", "-", "*", "/", "%", "!", "~", "&", "|", "^", "&&", "||", "??", "?.", "=", "==", "!=", "<", "<=", ">", ">=", "<<", ">>", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "<<=", ">>="]) {
        expectScope(operator, operator, "keyword.operator.aside");
    }
    for (const optional of ["?[", "?("]) expectScope(optional, "?", "keyword.operator.aside");
});

test("strings and nested comments isolate names and recover to code", () => {
    const lines = tokens("/* outer class\n/* inner let name */\nfn still_comment */ let visible = 1;");
    for (const line of lines.slice(0, 2)) {
        assert.ok(line.every(token => token.scopes.includes("comment.block.aside")));
    }
    assert.ok(lines[2].some(token => token.text === "visible" && token.scopes.includes("variable.other.readwrite.aside")));
    for (const source of ['"class name"', 'r"class name"', '"""class name"""', 'r"""class name"""', '// class name', '/// class name']) {
        const result = tokens(source)[0];
        assert.ok(result.every(token => !token.scopes.some(scope => scope.startsWith("variable.") || scope.startsWith("storage."))));
    }
    const multiline = tokens('"""first\nclass still_text\n""" let visible = 1;');
    assert.ok(multiline[1].every(token => token.scopes.includes("string.quoted.triple.aside")));
    assert.ok(multiline[2].some(token => token.text === "visible" && token.scopes.includes("variable.other.readwrite.aside")));
    expectScope(String.raw`"a\n\u{4E2D}\"b"`, String.raw`\n`, "constant.character.escape.aside");
    expectScope(String.raw`"a\q"`, String.raw`\q`, "invalid.illegal.escape.aside");
    expectScope("/// doc comment", "/// doc comment", "comment.line.documentation.aside");
    expectScope("//// divider comment", "//// divider comment", "comment.line.double-slash.aside");
    assert.ok(tokens("//// divider comment")[0].every(token => !token.scopes.includes("comment.line.documentation.aside")));
    assert.ok(!tokens(String.raw`r"a\n"`)[0].some(token => token.scopes.includes("constant.character.escape.aside")));
});

test("interpolated expressions expose code token types, including nested braces and strings", () => {
    const source = 'f"hello {{literal}} {({name: 角色}).name} {"nested"}"';
    expectScope(source, "角色", "variable.other.readwrite.aside");
    expectScope(source, "{{", "constant.character.escape.aside");
    expectScope(source, "nested", "string.quoted.double.aside");
    const result = grammar.tokenizeLine2(source, textmate.INITIAL).tokens;
    function tokenTypeAt(index) {
        let metadata;
        for (let offset = 0; offset < result.length && result[offset] <= index; offset += 2) metadata = result[offset + 1];
        return (metadata >>> 8) & 3;
    }
    assert.equal(tokenTypeAt(source.indexOf("hello")), 2);
    assert.equal(tokenTypeAt(source.indexOf("角色")), 0);
    assert.equal(tokenTypeAt(source.indexOf("nested")), 2);
    const multiline = tokens('f"""first\n{角色}\nlast"""');
    assert.ok(multiline[1].some(token => token.text === "角色" && token.scopes.includes("meta.embedded.expression.aside")));
});

test("editor word boundaries keep completion prefixes and Unicode names intact", async () => {
    const config = JSON.parse(await readFile("language-configuration.json", "utf8"));
    const { pattern, flags } = config.wordPattern;
    const words = [..."tex 角色.积分 café::𐐀名 callback?() 0xff 1.25e-3".matchAll(new RegExp(pattern, flags))].map(match => match[0]);
    assert.deepEqual(words, ["tex", "角色", "积分", "café", "𐐀名", "callback", "0xff", "1.25e-3"]);
});

test("indentation recognizes blocks after URL and raw strings", async () => {
    const config = JSON.parse(await readFile("language-configuration.json", "utf8"));
    const increase = new RegExp(config.indentationRules.increaseIndentPattern);
    const decrease = new RegExp(config.indentationRules.decreaseIndentPattern);
    for (const source of ["fn main() {", 'let url = "https://example.test"; if ready {', String.raw`let path = r"a\"; if ready {`, "call(", "let items = ["]) {
        assert.ok(increase.test(source), source);
    }
    for (const source of ["// comment {", 'let message = "{";', "fn main() {}", "call()", "let items = [];"]) {
        assert.ok(!increase.test(source), source);
    }
    assert.ok(!increase.test(`let message = ${Array(256).fill('r"plain"').join(" + ")};`));
    for (const source of ["}", "    ]", "    )"]) assert.ok(decrease.test(source), source);
});

test("interpolation delimiters and lone closing braces are scoped accurately", () => {
    const source = 'f"score: {score} }}"';
    expectScope(source, "{", "punctuation.section.interpolation.begin.aside");
    expectScope(source, "score}", "meta.interpolation.aside");
    expectScope(source, "}}", "constant.character.escape.aside");

    const invalid = 'f"oops } here"';
    expectScope(invalid, "}", "invalid.illegal.interpolation.aside");
});

test("rich-text markup tags highlight inside rich() calls without affecting ordinary strings", () => {
    const line = 'narrator(rich("[color=#ffd580][b]Hello[/b][/color][pause=0.5][[literal]]"));';
    expectScope(line, "rich", "entity.name.function.aside");
    expectScope(line, "color", "entity.name.tag.aside");
    expectScope(line, "#ffd580", "string.unquoted.attribute-value.aside");
    expectScope(line, "pause", "entity.name.tag.aside");
    expectScope(line, "0.5", "string.unquoted.attribute-value.aside");
    expectScope(line, "[[", "constant.character.escape.aside");
    const closingBrackets = tokens(line)[0].filter(token => token.text.includes("]]"));
    assert.ok(closingBrackets.length > 0);
    assert.ok(closingBrackets.every(token => !token.scopes.includes("constant.character.escape.aside")));

    const escapedOpen = tokens('rich("[[b] [b]bold[/b]")')[0];
    const firstBIndex = 'rich("[[b] [b]bold[/b]")'.indexOf("[[b]") + 2;
    const firstBToken = escapedOpen.find(token => token.startIndex <= firstBIndex && firstBIndex < token.endIndex);
    assert.ok(!firstBToken?.scopes.includes("entity.name.tag.aside"));

    const interpolated = 'rich(f"[ruby=ほしぞら]{sky}[/ruby]")';
    expectScope(interpolated, "ruby", "entity.name.tag.aside");
    expectScope(interpolated, "ほしぞら", "string.unquoted.attribute-value.aside");
    expectScope(interpolated, "sky", "variable.other.readwrite.aside");

    // Ordinary strings should not tokenize [b] as a rich text tag.
    const plain = tokens('let text = "[b]plain[/b]";')[0];
    assert.ok(plain.every(token => !token.scopes.includes("entity.name.tag.aside")));
});

test("language configuration provides region folding, block comment pairs and doc enter rules", async () => {
    const config = JSON.parse(await readFile("language-configuration.json", "utf8"));
    const startMarker = new RegExp(config.folding.markers.start);
    const endMarker = new RegExp(config.folding.markers.end);
    assert.ok(startMarker.test("  // #region Dialogue"));
    assert.ok(startMarker.test("// region Setup"));
    assert.ok(endMarker.test("  // #endregion"));
    assert.ok(endMarker.test("// endregion"));

    const opens = config.autoClosingPairs.map(pair => pair.open);
    for (const open of ["{", "[", "(", "\"", "\"\"\"", "/*"]) {
        assert.ok(opens.includes(open), `Missing autoClosingPair for ${open}`);
    }
    assert.ok(config.onEnterRules.some(rule => new RegExp(rule.beforeText).test("/// doc comment")));
    assert.ok(!config.onEnterRules.some(rule => new RegExp(rule.beforeText).test("//// divider comment")));
    assert.ok(config.onEnterRules.some(rule => new RegExp(rule.beforeText).test("/**")));
});

test("snippets define unique prefixes and valid bodies for Aside 0.5 constructs", async () => {
    const snippets = JSON.parse(await readFile("snippets/aside.json", "utf8"));
    const prefixes = new Set();
    for (const [name, entry] of Object.entries(snippets)) {
        assert.equal(typeof entry.prefix, "string", `${name} must have a string prefix`);
        assert.ok(entry.prefix.length > 0, `${name} prefix must not be empty`);
        assert.ok(!prefixes.has(entry.prefix), `Duplicate snippet prefix: ${entry.prefix}`);
        prefixes.add(entry.prefix);
        const body = Array.isArray(entry.body) ? entry.body.join("\n") : entry.body;
        assert.equal(typeof body, "string", `${name} must have a string or string[] body`);
        assert.ok(body.trim().length > 0, `${name} body must not be empty`);
        assert.equal(typeof entry.description, "string", `${name} must have a description`);
    }
    for (const expected of ["fn", "main", "chapter", "story", "character", "narrator", "choose", "rich", "stage", "transition", "view", "model", "derive", "match", "while", "whilelet", "class", "subclass"]) {
        assert.ok(prefixes.has(expected), `Expected snippet prefix: ${expected}`);
    }

    const rawSnippets = await readFile("snippets/aside.json", "utf8");
    for (const legacy of ["horizontal-tb", "vertical-rl", "vertical-lr", "bottom-start", "bottom-end", "top-start", "top-end", "left-start", "left-end", "right-start", "right-end"]) {
        assert.ok(!rawSnippets.includes(legacy), `Snippets should not use legacy kebab-case value: ${legacy}`);
    }
    assert.ok(!/\.stop\([^)]*\bfade\s*:/.test(rawSnippets), "Snippets should use fade_out: instead of fade: on audio.stop");
});

test("while let and if let highlight keywords, enum variants, and pattern bindings accurately", () => {
    const enumLoop = "while let Step.Next { value } = next_step() {";
    expectScope(enumLoop, "while", "keyword.control.aside");
    expectScope(enumLoop, "let", "storage.modifier.aside");
    expectScope(enumLoop, "Step", "entity.name.type.aside");
    expectScope(enumLoop, "Next", "variable.other.enummember.aside");
    expectScope(enumLoop, "value", "variable.other.readwrite.aside");
    expectScope(enumLoop, "=", "keyword.operator.aside");
    expectScope(enumLoop, "next_step", "entity.name.function.aside");

    const qualifiedLoop = "while let game::Step.Next { value: item, .. } = iter.next() {";
    expectScope(qualifiedLoop, "game", "entity.name.namespace.aside");
    expectScope(qualifiedLoop, "Step", "entity.name.type.aside");
    expectScope(qualifiedLoop, "Next", "variable.other.enummember.aside");
    expectScope(qualifiedLoop, "value", "variable.parameter.aside");
    expectScope(qualifiedLoop, "item", "variable.other.readwrite.aside");
    expectScope(qualifiedLoop, "..", "keyword.operator.aside");
    expectScope(qualifiedLoop, "next", "entity.name.function.member.aside");

    const unitOrLoop = "while let Step.Stop | Step.Done = poll() {";
    expectScope(unitOrLoop, "Step", "entity.name.type.aside");
    expectScope(unitOrLoop, "Stop", "variable.other.enummember.aside");
    expectScope(unitOrLoop, "|", "keyword.operator.aside");
    expectScope(unitOrLoop, "Done", "variable.other.enummember.aside");

    const tupleLoop = "while let (a, b) = pairs[index] {";
    expectScope(tupleLoop, "while", "keyword.control.aside");
    expectScope(tupleLoop, "let", "storage.modifier.aside");
    expectScope(tupleLoop, "a", "variable.other.readwrite.aside");
    expectScope(tupleLoop, "b", "variable.other.readwrite.aside");

    const arrayLoop = "while let [head, ...tail] = items {";
    expectScope(arrayLoop, "head", "variable.other.readwrite.aside");
    expectScope(arrayLoop, "...", "keyword.operator.aside");
    expectScope(arrayLoop, "tail", "variable.other.readwrite.aside");

    const stringPattern = 'while let "=" = next_token() {';
    expectScope(stringPattern, '"="', "string.quoted.double.aside");
    expectScope(stringPattern, "next_token", "entity.name.function.aside");

    const multiline = tokens("while let Step.Next {\n    value,\n} = next_step() {");
    assert.ok(multiline[0].some(token => token.text === "Next" && token.scopes.includes("variable.other.enummember.aside")));
    assert.ok(multiline[1].some(token => token.text === "value" && token.scopes.includes("variable.other.readwrite.aside")));
    assert.ok(multiline[2].some(token => token.text === "next_step" && token.scopes.includes("entity.name.function.aside")));

    // Incomplete while let should recover on the next statement rather than trapping following code.
    const incomplete = tokens("while let Step.Next { value }\nlet visible = obj.prop;");
    assert.ok(incomplete[1].some(token => token.text === "let" && token.scopes.includes("storage.modifier.aside")));
    assert.ok(incomplete[1].some(token => token.text === "prop" && token.scopes.includes("variable.other.property.aside")));
});

test("canonical host API calls and tuple properties tokenize cleanly", () => {
    expectScope('text("hi", writing_mode: "vertical_rl");', "writing_mode", "variable.parameter.aside");
    expectScope('popup(placement: "bottom_start", offset: 4);', "placement", "variable.parameter.aside");
    expectScope("track.stop(fade_out: 0.5);", "fade_out", "variable.parameter.aside");
    expectScope('image("ui/box.png", slice: (8, 8, 8, 8), corner_colors: ("#ffffff", "#ffffff", "#000000", "#000000"));', "slice", "variable.parameter.aside");
    expectScope("stage.transition(change: || {}, target: scene, duration: 0.5, owner: panel);", "owner", "variable.parameter.aside");
});
