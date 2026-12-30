import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EXIT, RESULT_SCHEMA } from "../../src/result.js";

// README.md (Chinese) and README.en.md (English) are a short quick start, and they must say the same things.
// The operational reference under docs/ is bilingual. The Chinese protocol notes are a shared historical source.
// These tests read each pair
// the way a reader does: by structure, by the numbers in the prose, by the identifiers it names, and by the
// tables that are a contract (result fields, options, commands, exit codes, modes, environment variables).

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (file) => readFileSync(resolve(ROOT, file), "utf8");
const DOCS = readdirSync(resolve(ROOT, "docs"))
  .filter((file) => file.endsWith(".md"))
  .sort()
  .map((file) => `docs/${file}`);
const PROTOCOL = "docs/protocol.md";
const ZH_DOCS = DOCS.filter((file) => !file.endsWith(".en.md"));
/** Each pair of a Chinese page and its English twin, the READMEs first. */
const PAIRS = [["README.md", "README.en.md"], ...ZH_DOCS
  .filter((file) => file !== PROTOCOL)
  .map((file) => [file, file.replace(/\.md$/, ".en.md")])];
const PAGES = ["AGENTS.md", "skills/zcode-bridge/SKILL.md", "README.md", "README.en.md", ...DOCS];

const page = {};
const load = (file) => (page[file] ??= parse(read(file)));

/** Headings, tables, code blocks and explicit anchors of a page, and its prose with the code blocks left out. */
function parse(text) {
  const headings = [];
  const tables = [];
  const codeBlocks = [];
  const anchors = [];
  const prose = [];
  let fence = null;
  let block = null;
  let table = null;
  for (const line of text.split("\n")) {
    const mark = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length) {
        codeBlocks.push(block);
        fence = null;
      } else block.body.push(line);
      prose.push("");
      continue;
    }
    if (mark) {
      fence = mark[1];
      block = { lang: mark[2].trim(), body: [] };
      prose.push("");
      continue;
    }
    prose.push(line);
    const heading = /^(#{1,6}) (.*)$/.exec(line);
    if (heading) {
      headings.push({ level: heading[1].length, text: heading[2] });
      // The anchor GitHub gives a heading: lower case, punctuation dropped, spaces turned into hyphens.
      const id = heading[2].toLowerCase().replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, "").replace(/ /g, "-");
      headings.at(-1).id = id;
      anchors.push(id);
    }
    for (const [, id] of line.matchAll(/<a (?:id|name)="([^"]+)"><\/a>/g)) anchors.push(id);
    if (line.startsWith("|")) {
      if (!table) {
        table = [];
        tables.push(table);
      }
      table.push(line);
    } else table = null;
  }
  assert.equal(fence, null, "unclosed Markdown code fence");
  return { headings, tables, codeBlocks, anchors, prose: prose.join("\n") };
}

// A cell is split on the pipes that are not escaped, so `<allow\|deny>` stays one value.
const cells = (line) => line.replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map((cell) => cell.trim());
const headerOf = (table) => cells(table[0])[0];
/** Rows of a table without its header row and the line under it. */
const rowsOf = (table) => table.slice(2);
const tableWithHeader = (page, names) => {
  const table = page.tables.find((candidate) => names.includes(headerOf(candidate)));
  assert.ok(table, `no table with the header ${names.join(" / ")}`);
  return table;
};
const backticked = (text) => [...text.matchAll(/`([^`]+)`/g)].map((match) => match[1]);

/** The numbers of the prose, with "3 万" and "30,000" written the same way. */
function numbers(text) {
  const normalized = parse(text).prose
    // Thousands separators go, every group of them: "16,740,000" and "1674 万" both read as 16740000.
    .replace(/(?<=\d),(?=\d{3}(?!\d))/g, "")
    .replace(/(\d+(?:\.\d+)?)\s*万/g, (_, value) => String(Number(value) * 10000));
  const counts = new Map();
  for (const number of normalized.match(/\d+(?:\.\d+)?/g) ?? []) counts.set(number, (counts.get(number) ?? 0) + 1);
  return counts;
}
const asMap = (items) => {
  const counts = new Map();
  for (const item of items) counts.set(item, (counts.get(item) ?? 0) + 1);
  return counts;
};
const different = (a, b) => [...new Set([...a.keys(), ...b.keys()])].filter((name) => a.get(name) !== b.get(name));

/**
 * Code spans that hold a fact rather than prose: one token of ASCII, without a placeholder. Hand-written pairs
 * split and merge the other spans, so this one is compared as a set.
 */
const identifiers = (text) =>
  new Set(
    backticked(parse(text).prose).filter(
      (span) => /^[\x20-\x7e]+$/.test(span) && !/[<$]/.test(span) && !/\s/.test(span) && !/\[\s*[^\]\s][^\]]*\]/.test(span),
    ),
  );
/** Code spans that are a format with a translated word, so the two languages name them differently. */
const TRANSLATED_IDENTIFIERS = new Set(["scope:name"]);

/** Compare links to the same reference section across languages, using the actual heading in each file. */
function links(from) {
  const targets = [];
  for (const [, target] of load(from).prose.matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^(https?:|mailto:)/.test(target)) {
      targets.push(target);
      continue;
    }
    const [file, fragment] = target.split("#");
    const to = file ? relative(ROOT, resolve(ROOT, dirname(from), file)) : from;
    const pair = PAIRS.find((files) => files.includes(to));
    const heading = fragment && pair
      ? load(to).headings.findIndex(({ id }) => id === decodeURIComponent(fragment))
      : -1;
    const section = heading >= 0 ? `#heading-${heading}` : fragment ? `#${fragment}` : "";
    targets.push(`${pair?.[0] ?? to}${section}`);
  }
  return asMap(targets);
}

test("every operational page has a twin and the protocol notes have a shared Chinese page", () => {
  for (const [zh, en] of PAIRS) {
    assert.ok(existsSync(resolve(ROOT, zh)), `${zh} is missing`);
    assert.ok(existsSync(resolve(ROOT, en)), `${en} is missing: ${zh} has no English twin`);
  }
  assert.deepEqual([PROTOCOL, ...PAIRS.flat().filter((file) => file.startsWith("docs/"))].sort(), DOCS);
});

test("each page and its twin have the same structure", () => {
  for (const [zh, en] of PAIRS) {
    const [pageZh, pageEn] = [load(zh), load(en)];
    assert.deepEqual(pageEn.headings.map((heading) => heading.level), pageZh.headings.map((heading) => heading.level), `${en}: the headings do not line up`);
    assert.deepEqual(pageEn.tables.map(rowsOf).map((rows) => rows.length), pageZh.tables.map(rowsOf).map((rows) => rows.length), `${en}: the tables do not have the same number of rows`);
    assert.deepEqual(pageEn.codeBlocks.map((block) => [block.lang, block.body.length]), pageZh.codeBlocks.map((block) => [block.lang, block.body.length]), `${en}: the code blocks do not line up`);
    // A sample holds no prose, so it is the same in both pages.
    pageZh.codeBlocks.forEach((block, index) => {
      if (["json", "js", "ndjson"].includes(block.lang))
        assert.deepEqual(pageEn.codeBlocks[index].body, block.body, `${en}: code block ${index + 1} differs`);
    });
  }
});

test("each page and its twin state the same numbers and link to the same pages", () => {
  for (const [zh, en] of PAIRS) {
    assert.deepEqual(different(numbers(read(zh)), numbers(read(en))), [], `${en}: a number appears a different number of times`);
    assert.deepEqual(different(links(zh), links(en)), [], `${en}: a link target differs`);
  }
});

test("each page and its twin name the same identifiers and options", () => {
  for (const [zh, en] of PAIRS) {
    const [zhSpans, enSpans] = [identifiers(read(zh)), identifiers(read(en))];
    for (const [side, spans, other] of [["zh", zhSpans, enSpans], ["en", enSpans, zhSpans]])
      assert.deepEqual(
        [...spans].filter((span) => !other.has(span) && !TRANSLATED_IDENTIFIERS.has(span)).sort(),
        [],
        `${en}: ${side} names an identifier that the other page does not`,
      );
    const options = (text) => asMap(text.match(/(?<![\w-])--[a-z][a-z-]*/g) ?? []);
    assert.deepEqual(different(options(read(zh)), options(read(en))), [], `${en}: an option appears a different number of times`);
  }
});

test("every field of a real result is in both field tables, in the same order, and no other field", () => {
  const sample = load("docs/result.md").codeBlocks.find((block) => block.lang === "json");
  const result = JSON.parse(sample.body.join("\n"));
  assert.equal(result.schema, RESULT_SCHEMA, "the sample is not a document of the current schema");
  const fields = new Set(Object.keys(result));
  const documented = { zh: null, en: null };
  for (const [language, file] of [["zh", "docs/result.md"], ["en", "docs/result.en.md"]]) {
    const orderedNames = rowsOf(tableWithHeader(load(file), language === "zh" ? ["字段"] : ["Field"]))
      .flatMap((row) => backticked(cells(row)[0]).map((name) => name.replace(/\[\]$/, "")));
    const names = new Set(orderedNames);
    assert.equal(names.size, orderedNames.length, `${language}: duplicate result field`);
    for (const field of fields) assert.ok(names.has(field), `${language}: the result has "${field}" and the table does not`);
    assert.deepEqual(
      [...names].filter((name) => !fields.has(name)).sort(),
      ["credentialSources"],
      `${language}: the table documents a field that the sample does not have, or one is missing`,
    );
    documented[language] = orderedNames;
  }
  assert.deepEqual(documented.en, documented.zh);
});

test("every option, command and exit code of the program is in both reference pages", () => {
  const options = [...read("src/args.js").matchAll(/"(--[a-z-]+)":/g)].map((match) => match[1]);
  const cliSource = read("src/cli.js");
  const commandsSource = cliSource.split("const COMMANDS = {")[1].split("};")[0];
  const commandOptions = [...cliSource.matchAll(/"(--[a-z-]+)":/g)].map((match) => match[1]);
  const entryOptions = [...cliSource.matchAll(/command === "(-[\w-]+)"/g)].map((match) => match[1]);
  const commands = [...commandsSource.matchAll(/^\s+([a-z]+): command/gm)].map((match) => match[1]);
  // The launcher ends with 127 when it finds no Node.js runtime. The CLI cannot report that one itself.
  const exitCodes = [...new Set(Object.values(EXIT)), 127];
  assert.ok(options.includes("--credential") && commands.includes("doctor"), "the sources were read wrong");
  assert.match(read("bin/zcode-bridge"), /exit 127/, "the launcher no longer exits with 127");
  for (const [language, file, first, last] of [
    ["zh", "docs/cli.md", "命令", "退出码"],
    ["en", "docs/cli.en.md", "Commands", "Exit codes"],
  ]) {
    const reference = read(file);
    const from = reference.indexOf(`\n## ${first}\n`);
    const to = reference.indexOf(`\n## ${last}\n`);
    assert.ok(from >= 0 && to > from, `${file}: the reference headings changed`);
    const text = reference.slice(from, to);
    for (const option of options) assert.ok(text.includes(`\`${option}\``) || text.includes(`\`${option} `), `${language}: ${option} is not on the page`);
    const commandRows = rowsOf(tableWithHeader(load(file), language === "zh" ? ["命令"] : ["Command"]));
    for (const command of commands) assert.ok(commandRows.some((row) => cells(row)[0].startsWith(`\`${command} `)), `${language}: command ${command} has no row`);
    for (const option of commandOptions) assert.ok(commandRows.some((row) => cells(row)[0].includes(option)), `${language}: command option ${option} has no row`);
    for (const option of entryOptions) {
      assert.ok(backticked(load(file).prose).some((span) => span === option || span === `zcode-bridge ${option}`),
        `${language}: entry option ${option} is not documented`);
    }
    const exitRows = rowsOf(tableWithHeader(load(file), language === "zh" ? ["码"] : ["Code"]));
    for (const code of exitCodes) assert.ok(exitRows.some((row) => cells(row)[0] === `\`${code}\``), `${language}: exit code ${code} has no row`);
    assert.equal(exitRows.length, exitCodes.length, `${language}: a row describes an exit code the program never returns`);
  }
});

test("every mode and every variable of the bridge is in both languages", () => {
  const modes = [...read("src/session.js").match(/export const MODES = \[([^\]]*)\]/)[1].matchAll(/"([a-z]+)"/g)].map((match) => match[1]);
  const variables = [
    ...[...read("src/env.js").match(/export const BRIDGE_ENV = \{([^}]*)\}/s)[1].matchAll(/"([A-Z_]+)"/g)].map((match) => match[1]),
    "ZCODE_BRIDGE_RETENTION_DAYS",
  ];
  assert.ok(modes.includes("guarded") && variables.includes("ZCODE_APP"), "the sources were read wrong");
  for (const [language, file] of [["zh", "docs/unattended.md"], ["en", "docs/unattended.en.md"]]) {
    const modeRows = rowsOf(tableWithHeader(load(file), ["`--mode`"]));
    assert.equal(modeRows.length, modes.length, `${language}: the modes table does not have one row for each mode`);
    for (const mode of modes) assert.ok(modeRows.some((row) => cells(row)[0].startsWith(`\`${mode}\``)), `${language}: mode ${mode} has no row`);
  }
  for (const [language, file] of [["zh", "docs/cli.md"], ["en", "docs/cli.en.md"]])
    for (const name of variables) assert.ok(read(file).includes(`\`${name}\``), `${language}: ${name} is not on the reference page`);
});

test("the code the README used to hold is on the page that now holds its section", () => {
  const blockWith = (file, text) => load(file).codeBlocks.some((block) => block.body.join("\n").includes(text));
  for (const file of ["docs/cli.md", "docs/cli.en.md"]) assert.ok(blockWith(file, "zcode-bridge run - --cwd ~/code/my-repo <<'EOF'"), `${file}: the stdin example is gone`);
  for (const file of ["docs/workflows.md", "docs/workflows.en.md"]) {
    assert.ok(blockWith(file, "--interactive --mode plan --timeout 300"), `${file}: the interactive example is gone`);
    assert.ok(blockWith(file, "zcode-bridge answer"), `${file}: the answer example is gone`);
  }
  for (const file of ["docs/unattended.md", "docs/unattended.en.md"]) {
    assert.ok(blockWith(file, '{"version":1,"allow":[{"toolName":"Bash","input":{"command":"/usr/bin/true"}}]}'), `${file}: the permission config example is gone`);
    assert.ok(blockWith(file, "--permission-config ./policy.json"), `${file}: the command that uses the permission config is gone`);
  }
  for (const file of ["docs/development.md", "docs/development.en.md"]) {
    assert.ok(blockWith(file, 'import { runTask } from "./zcode-bridge/src/index.js";'), `${file}: the Node library example is gone`);
    assert.ok(blockWith(file, "onPermission: async ({ toolName, input })"), `${file}: the Node library example lost onPermission`);
  }
});

test("every relative link of the documentation leads to a file, and to a heading or anchor of that file", () => {
  for (const from of PAGES) {
    for (const [, target] of read(from).matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^(https?:|mailto:)/.test(target)) continue;
      const [file, fragment] = target.split("#");
      const to = file ? relative(ROOT, resolve(ROOT, dirname(from), file)) : from;
      assert.ok(existsSync(resolve(ROOT, to)) && statSync(resolve(ROOT, to)).isFile(), `${from}: the link to ${target} leads to no file`);
      if (fragment) assert.ok(load(to).anchors.includes(decodeURIComponent(fragment)), `${from}: the link to ${target} names no heading or anchor`);
    }
  }
});

test("the documentation has no path of one machine", () => {
  for (const from of PAGES) {
    const text = read(from);
    // The name is joined here so that the repository does not contain it, not even in this test.
    assert.ok(!text.includes(["Cascade", "Projects"].join("")), `${from}: names a directory of one machine`);
    for (const [, area, name] of text.matchAll(/\/(Users|home)\/([^/\s`"'`)，。]+)/g))
      assert.ok(name === "<you>" || name === "me", `${from}: /${area}/${name} is a path of one machine`);
  }
});

// The wording rules of the READMEs. Each entry is a name and a pattern that plain technical
// writing does not need: long dashes, curly quotes, arrows in prose, and a few stock phrases.
const SLOP = [
  ["long dash", /——|—|–/],
  ["ai vocabulary", /\b(additionally|crucial|delve|enhance|foster|landscape|pivotal|showcase|testament|underscore|vibrant|seamless|robust|leverage|utilize|comprehensive|streamline|effortless)\b/i],
  ["serves as", /\b(serves? as|stands as|boasts?|features?)\b/i],
  ["not just but", /\bnot (just|only|merely)\b[^.]{0,40}\bbut\b/i],
  ["metaphor noun", /\b(substrate|wedge|vector|nexus|primitive|harness|paradigm|ratchet|north star|flywheel)\b/i],
  ["chatbot phrase", /\b(I hope this helps|let me know if|feel free to)\b/i],
  ["filler", /\b(in order to|it is important to note that|it's worth noting|it is worth noting)\b/i],
  ["emoji", /\p{Extended_Pictographic}/u],
  ["curly quote", /[“”‘’]/],
  ["zh: a physical verb for thinking", /接住|击穿|拆解|打通|抓住|落地|深耕|赋能|抓手|沉淀|闭环|拉齐|对齐|链路|痛点|颗粒度/],
  ["zh: not A but B", /不是[^。；]{1,40}而是/],
  ["zh: a judgement and a colon", /(很简单|有几个亮点|最让人印象深刻|核心理念|清晰分层|最值得知道|值得知道的|需要注意的是|需要知道的是)[^。；]{0,12}：/],
  ["zh: colloquial metaphor", /手滑|跟着这条链|抢额度|撞(上|套餐|限流)|花(的|了)?(是)?(个人账号|API|套餐|两份)|白等|兜底|兜住|改口|收场|拖着|拖着跑|卡住|摸|踩|扛/],
  ["arrow in prose", /→/],
];

test("the prose of both READMEs is plain", () => {
  for (const [name, file] of [["README.md", "README.md"], ["README.en.md", "README.en.md"]]) {
    // Code spans are left out: they hold names and values, not prose.
    const prose = load(file).prose.replace(/`[^`]*`/g, " ");
    for (const [label, pattern] of SLOP) {
      const hits = [...prose.matchAll(new RegExp(pattern.source, pattern.flags.includes("u") ? "giu" : "gi"))];
      assert.deepEqual(hits.length, 0, `${name}: ${label} at ${JSON.stringify(prose.slice(Math.max(0, hits[0]?.index ?? 0), (hits[0]?.index ?? 0) + 30))}`);
    }
  }
});

test("the documentation index of each README lists the pages of its language", () => {
  for (const [file, heading, pages] of [
    ["README.md", "## 文档", ZH_DOCS],
    ["README.en.md", "## Documentation", [...PAIRS.slice(1).map(([, en]) => en), PROTOCOL]],
  ]) {
    const index = read(file).slice(read(file).indexOf(`${heading}\n`));
    for (const doc of pages) assert.ok(index.includes(`](${doc})`), `${file}: ${doc} is not in the index`);
    assert.equal(rowsOf(tableWithHeader(load(file), file === "README.md" ? ["文件"] : ["File"])).length, pages.length, `${file}: the index has a row for a page that does not exist, or lacks one`);
  }
  assert.match(read("README.md").split("\n").slice(0, 4).join("\n"), /\[English\]\(README\.en\.md\)/);
  assert.match(read("README.en.md").split("\n").slice(0, 4).join("\n"), /\[中文\]\(README\.md\)/);
  assert.match(load("README.en.md").prose, /\[[^\]\n]+\(Chinese\)\]\(docs\/protocol\.md\)/);
});

test("both quick starts retain their original README anchors", () => {
  for (const [file, anchors] of [
    ["README.md", "目标 原理 安装 用法 给-agent-的最短用法 命令 退出码 结果文档 无人值守时的默认行为 账号与额度 子代理与后台任务 mcp 配置 已知限制 故障排查 开发 作为-node-库使用 文档 许可证"],
    ["README.en.md", "goal how-it-works install usage the-shortest-usage-for-an-agent commands exit-codes the-result-document default-behavior-without-a-person-present accounts-and-quotas subagents-and-background-tasks mcp configuration known-limits troubleshooting development use-as-a-node-library documentation license"],
  ]) {
    for (const id of anchors.split(" ")) assert.ok(load(file).anchors.includes(id), `${file}: #${id} is missing`);
    assert.ok(read(file).trimEnd().split("\n").length >= 75 && read(file).trimEnd().split("\n").length <= 95, `${file}: expected 75–95 lines`);
  }
});
