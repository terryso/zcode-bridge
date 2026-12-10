import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EXIT } from "../../src/result.js";

// README.md (Chinese) and README.en.md (English) must say the same things. These tests read both
// pages the way a reader does: by structure, by the numbers in the prose, and by the tables that
// are a contract (result fields, options, commands, exit codes).

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (file) => readFileSync(resolve(ROOT, file), "utf8");
const zh = read("README.md");
const en = read("README.en.md");
const DOCS = readdirSync(resolve(ROOT, "docs"))
  .filter((file) => file.endsWith(".md"))
  .map((file) => `docs/${file}`);

/** Headings, tables and code blocks of a page, and its prose with the code blocks left out. */
function parse(text) {
  const headings = [];
  const tables = [];
  const codeBlocks = [];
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
    if (heading) headings.push({ level: heading[1].length, text: heading[2] });
    if (line.startsWith("|")) {
      if (!table) {
        table = [];
        tables.push(table);
      }
      table.push(line);
    } else table = null;
  }
  return { headings, tables, codeBlocks, prose: prose.join("\n") };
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
    .replace(/(\d),(\d{3})(?!\d)/g, "$1$2")
    .replace(/(\d+)\s*万/g, (_, value) => String(Number(value) * 10000));
  const counts = new Map();
  for (const number of normalized.match(/\d+(?:\.\d+)?/g) ?? []) counts.set(number, (counts.get(number) ?? 0) + 1);
  return counts;
}

const pageZh = parse(zh);
const pageEn = parse(en);

test("README.md and README.en.md have the same structure", () => {
  assert.deepEqual(
    pageEn.headings.map((heading) => heading.level),
    pageZh.headings.map((heading) => heading.level),
    "the headings do not line up",
  );
  assert.deepEqual(
    pageEn.tables.map(rowsOf).map((rows) => rows.length),
    pageZh.tables.map(rowsOf).map((rows) => rows.length),
    "the tables do not have the same number of rows",
  );
  assert.deepEqual(
    pageEn.codeBlocks.map((block) => [block.lang, block.body.length]),
    pageZh.codeBlocks.map((block) => [block.lang, block.body.length]),
    "the code blocks do not line up",
  );
  // The sample holds no prose, so it is the same in both pages.
  pageZh.codeBlocks.forEach((block, index) => {
    if (block.lang === "json")
      assert.deepEqual(pageEn.codeBlocks[index].body, block.body, `code block ${index + 1} differs`);
  });
});

test("README.md and README.en.md state the same numbers", () => {
  const names = new Set([...numbers(zh).keys(), ...numbers(en).keys()]);
  const different = [...names].filter((name) => numbers(zh).get(name) !== numbers(en).get(name));
  assert.deepEqual(different, [], "a number appears a different number of times");
});

test("every field of a real result is in both field tables, and no other field is", () => {
  const sample = parse(read("docs/result.md")).codeBlocks.find((block) => block.lang === "json");
  const fields = new Set(Object.keys(JSON.parse(sample.body.join("\n"))));
  const documented = { zh: null, en: null };
  for (const [language, page] of [["zh", pageZh], ["en", pageEn]]) {
    const names = new Set(
      rowsOf(tableWithHeader(page, language === "zh" ? ["字段"] : ["Field"])).flatMap((row) => backticked(cells(row)[0]).map((name) => name.replace(/\[\]$/, ""))),
    );
    for (const field of fields) assert.ok(names.has(field), `${language}: the result has "${field}" and the table does not`);
    assert.deepEqual(
      [...names].filter((name) => !fields.has(name)).sort(),
      ["credentialSources"],
      `${language}: the table documents a field that the sample does not have, or one is missing`,
    );
    documented[language] = [...names].sort();
  }
  assert.deepEqual(documented.en, documented.zh);
});

test("every option, command and exit code of the program is in both READMEs", () => {
  const options = [...read("src/args.js").matchAll(/"(--[a-z-]+)":/g)].map((match) => match[1]);
  const commandsSource = read("src/cli.js").split("const COMMANDS = {")[1].split("};")[0];
  const commands = [...commandsSource.matchAll(/^\s+([a-z]+): command/gm)].map((match) => match[1]);
  assert.ok(options.includes("--credential") && commands.includes("doctor"), "the sources were read wrong");
  for (const [language, page, text] of [["zh", pageZh, zh], ["en", pageEn, en]]) {
    const section = () => {
      const names = language === "zh" ? ["命令", "退出码"] : ["Commands", "Exit codes"];
      const from = text.indexOf(`### ${names[0]}\n`);
      const to = text.indexOf(`### ${names[1]}\n`);
      return text.slice(from, to);
    };
    const commandsAndOptions = section();
    for (const option of options) assert.ok(commandsAndOptions.includes(`\`${option}\``) || commandsAndOptions.includes(`\`${option} `), `${language}: ${option} is not in the command section`);
    const commandRows = rowsOf(tableWithHeader(page, language === "zh" ? ["命令"] : ["Command"]));
    for (const command of commands) assert.ok(commandRows.some((row) => cells(row)[0].startsWith(`\`${command} `)), `${language}: command ${command} has no row`);
    const exitRows = rowsOf(tableWithHeader(page, language === "zh" ? ["码"] : ["Code"]));
    for (const code of new Set(Object.values(EXIT))) assert.ok(exitRows.some((row) => cells(row)[0] === `\`${code}\``), `${language}: exit code ${code} has no row`);
    assert.equal(exitRows.length, new Set(Object.values(EXIT)).size, `${language}: a row describes an exit code the program never returns`);
  }
});

test("every relative link of the documentation points at a file of the repository", () => {
  const pages = ["README.md", "README.en.md", "AGENTS.md", "skills/zcode-bridge/SKILL.md", ...DOCS];
  for (const page of pages) {
    for (const [, target] of read(page).matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^(https?:|mailto:|#)/.test(target)) continue;
      const file = target.split("#")[0];
      assert.ok(existsSync(resolve(ROOT, dirname(page), file)), `${page}: the link to ${target} leads nowhere`);
    }
  }
});

test("the documentation has no path of one machine", () => {
  const pages = ["README.md", "README.en.md", "AGENTS.md", "skills/zcode-bridge/SKILL.md", ...DOCS];
  for (const page of pages) {
    const text = read(page);
    // The name is joined here so that the repository does not contain it, not even in this test.
    assert.ok(!text.includes(["Cascade", "Projects"].join("")), `${page}: names a directory of one machine`);
    for (const [, area, name] of text.matchAll(/\/(Users|home)\/([^/\s`"'`)，。]+)/g))
      assert.ok(name === "<you>" || name === "me", `${page}: /${area}/${name} is a path of one machine`);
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
  for (const [name, text] of [["README.md", zh], ["README.en.md", en]]) {
    // Code spans are left out: they hold names and values, not prose.
    const prose = parse(text).prose.replace(/`[^`]*`/g, " ");
    for (const [label, pattern] of SLOP) {
      const hits = [...prose.matchAll(new RegExp(pattern.source, pattern.flags.includes("u") ? "giu" : "gi"))];
      assert.deepEqual(hits.length, 0, `${name}: ${label} at ${JSON.stringify(prose.slice(Math.max(0, hits[0]?.index ?? 0), (hits[0]?.index ?? 0) + 30))}`);
    }
  }
});

test("the documentation index of each README lists every page under docs/", () => {
  for (const [name, text, heading] of [["README.md", zh, "## 文档"], ["README.en.md", en, "## Documentation"]]) {
    const index = text.slice(text.indexOf(`${heading}\n`));
    for (const doc of DOCS) assert.ok(index.includes(`](${doc})`), `${name}: ${doc} is not in the index`);
  }
  assert.match(zh.split("\n").slice(0, 4).join("\n"), /\[English\]\(README\.en\.md\)/);
  assert.match(en.split("\n").slice(0, 4).join("\n"), /\[中文\]\(README\.md\)/);
});
