// Run with: npm test (node --test "lib/*.test.mjs"; needs Node 22, as in the Dockerfile)
//
// Each layout below is checked twice: against the files we expect by hand, and against
// TypeScript itself. For the second check the layout is written to a temp folder, TypeScript's
// language service picks the project for each file (the way an editor does), and
// ts.resolveModuleName says where each import goes. The import graph must agree.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { buildImportGraph, configLookup } from "./deps.js";
import { loadConfigs, createConfigLookup, createBudget, expandStar, parseJsonc, MAX_PATH_LENGTH } from "./tsconfig.js";
import {
  MONOREPO,
  VITE,
  EXTENDS_CHAIN,
  OWNERSHIP,
  NX_ANGULAR,
  WORKSPACE_EXPORTS,
  CHECK_JS,
  STRIPPED_NAME,
  PATHS_FINAL,
} from "./tsconfig.fixtures.mjs";

const json = (value) => JSON.stringify(value, null, 2);

let ts = null;
try {
  ts = createRequire(import.meta.url)("typescript");
} catch {
  // TypeScript is a dev dependency; without it only the hand-written expectations run.
}

const CONFIG = /(^|\/)(tsconfig[\w.-]*|jsconfig[\w.-]*|package)\.json$/;
const CODE = /\.(ts|tsx|js|jsx|mjs|cjs)$/;

// Mirrors app/api/graph/route.js: configs are found from the code files, not by filename.
async function graphFor(layout) {
  const all = Object.keys(layout);
  const code = all.filter((p) => CODE.test(p) && !CONFIG.test(p));
  const configs = await loadConfigs(all, code, async (paths) => new Map(paths.filter((p) => p in layout).map((p) => [p, layout[p]])));
  const contents = new Map(code.map((p) => [p, layout[p]]));
  return { graph: buildImportGraph(contents, undefined, configs), configs, contents };
}

const target = (g, from) => g.edges.filter((e) => e.from === from).map((e) => e.to);

// What TypeScript resolves every non-relative import in the layout to (null = unresolved),
// plus the config it uses for each file.
function typescriptAnswers(layout) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "repobrowser-ts-"));
  try {
    for (const [p, text] of Object.entries(layout)) {
      fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
      fs.writeFileSync(path.join(dir, p), text);
    }
    // Link workspace packages into node_modules, as npm/pnpm install does, so TypeScript can
    // follow an extends by package name the same way it does in a developer's checkout.
    // Each package goes into the node_modules of its own workspace root (the nearest folder
    // above it whose package.json lists workspaces), so two templates can reuse a name.
    const workspaceRoots = Object.entries(layout)
      .filter(([p, text]) => p.endsWith("package.json") && JSON.parse(text).workspaces)
      .map(([p]) => path.dirname(p));
    for (const [p, text] of Object.entries(layout)) {
      const name = p.endsWith("package.json") && !JSON.parse(text).workspaces && JSON.parse(text).name;
      if (!name) continue;
      const pkgDir = path.dirname(p);
      const root = workspaceRoots
        .filter((r) => r === "." || pkgDir.startsWith(`${r}/`))
        .sort((a, b) => b.length - a.length)[0] ?? ".";
      const link = path.join(dir, root, "node_modules", name);
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.symlinkSync(path.join(dir, path.dirname(p)), link, "dir");
    }
    const noop = () => {};
    const host = { ...ts.sys, watchFile: () => ({ close: noop }), watchDirectory: () => ({ close: noop }), setTimeout, clearTimeout, setImmediate, clearImmediate };
    const logger = { close: noop, hasLevel: () => false, loggingEnabled: () => false, perftrc: noop, info: noop, startGroup: noop, endGroup: noop, msg: noop, getLogFileName: () => undefined };
    const service = new ts.server.ProjectService({
      host,
      logger,
      cancellationToken: ts.server.nullCancellationToken,
      useSingleInferredProject: false,
      useInferredProjectPerProjectRoot: false,
      typingsInstaller: ts.server.nullTypingsInstaller,
    });
    const answers = [];
    for (const [file, text] of Object.entries(layout)) {
      if (!CODE.test(file)) continue;
      const abs = path.join(dir, file);
      service.openClientFile(abs);
      const project = service.getScriptInfo(abs).getDefaultProject();
      const configured = project.projectKind === ts.server.ProjectKind.Configured;
      const options = project.getCompilationSettings();
      for (const m of text.matchAll(/from\s*["']([^"'.][^"']*)["']/g)) {
        const hit = ts.resolveModuleName(m[1], abs, options, ts.sys).resolvedModule;
        answers.push({
          file,
          spec: m[1],
          config: configured ? path.relative(dir, project.getProjectName()) : null,
          resolved: hit ? path.relative(dir, hit.resolvedFileName) : null,
        });
      }
    }
    return answers;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function assertMatchesTypeScript(t, layout) {
  if (!ts) return t.skip("typescript is not installed");
  const { configs, contents } = await graphFor(layout);
  const lookup = configLookup(contents, configs);
  const answers = typescriptAnswers(layout);
  assert.ok(answers.length > 0);
  for (const { file, spec, config, resolved } of answers) {
    assert.equal(lookup.configFor(file)?.path ?? null, config, `config TypeScript uses for ${file}`);
    // Resolve this one import on its own, so other imports in the file can't hide a difference.
    const { graph } = await graphFor({ ...layout, [file]: `import x from "${spec}";` });
    const ours = target(graph, file)[0] ?? null;
    const local = resolved && !resolved.startsWith("node_modules/") ? resolved : null;
    assert.equal(ours, local, `${file}: "${spec}" (TypeScript: ${resolved ?? "unresolved"})`);
  }
}


test("monorepo: follows extends by workspace package name and ${configDir}", async () => {
  const { graph } = await graphFor(MONOREPO);
  assert.deepEqual(target(graph, "apps/web/src/app/page.tsx").sort(), [
    "apps/web/src/components/hero.tsx",
    "apps/web/src/env.js",
  ]);
  // The child's own paths replace the shared ones, so docs' @/ goes to content/, not src/.
  assert.deepEqual(target(graph, "apps/docs/src/page.tsx"), ["apps/docs/content/intro.ts"]);
  assert.deepEqual(target(graph, "packages/ui/src/button.tsx"), ["packages/ui/src/lib/cn.ts"]);
  assert.deepEqual(graph.warnings, []);
});

test("monorepo: matches TypeScript", (t) => assertMatchesTypeScript(t, MONOREPO));


test("vite: picks tsconfig.app.json through the solution config's references", async () => {
  const { graph, configs } = await graphFor(VITE);
  assert.deepEqual(target(graph, "src/main.tsx").sort(), ["src/components/App.tsx", "src/lib/index.ts"]);
  const lookup = createConfigLookup(configs.texts);
  assert.equal(lookup.configFor("src/main.tsx").path, "tsconfig.app.json");
  assert.equal(lookup.configFor("vite.config.ts").path, "tsconfig.node.json");
});

test("vite: matches TypeScript", (t) => assertMatchesTypeScript(t, VITE));


test("extends chain: baseUrl from two levels up, extends arrays, replaced paths", async () => {
  const { graph } = await graphFor(EXTENDS_CHAIN);
  assert.deepEqual(target(graph, "packages/api/src/index.ts"), ["shared/log.ts"]);
  // The later extends entry wins, and its paths are relative to the inherited baseUrl.
  assert.deepEqual(target(graph, "packages/worker/main.ts"), ["vendor/shared/log.ts"]);
  // web's own paths replace @shared/*, so that import is unresolved, as in TypeScript.
  assert.deepEqual(target(graph, "packages/web/src/app.ts"), ["packages/web/src/page.ts"]);
});

test("extends chain: matches TypeScript", (t) => assertMatchesTypeScript(t, EXTENDS_CHAIN));


test("ownership: include/exclude and allowJs decide which config a file uses", async () => {
  const { graph } = await graphFor(OWNERSHIP);
  assert.deepEqual(target(graph, "app/src/main.ts"), ["app/src/util.ts"]);
  // Excluded or outside include: TypeScript moves up to the root config.
  assert.deepEqual(target(graph, "app/src/main.spec.ts"), ["lib/util.ts"]);
  assert.deepEqual(target(graph, "app/scripts/seed.ts"), ["lib/util.ts"]);
  // No allowJs anywhere, so no config owns the .js file and the import stays unresolved.
  assert.deepEqual(target(graph, "app/src/legacy.js"), []);
});

test("ownership: matches TypeScript", (t) => assertMatchesTypeScript(t, OWNERSHIP));

test("warns when an extends or reference can't be followed instead of guessing", async () => {
  const { graph } = await graphFor({
    "tsconfig.json": json({ extends: "@tsconfig/node20/tsconfig.json", references: [{ path: "./missing" }], files: [] }),
    "web/tsconfig.json": json({ extends: "../tsconfig.shared.json" }),
    "web/a.ts": 'import b from "./b";',
    "web/b.ts": "export default 1;",
    "broken/tsconfig.json": "{ not json",
    "broken/x.ts": "export const x = 1;",
  });
  assert.deepEqual(target(graph, "web/a.ts"), ["web/b.ts"]);
  const text = graph.warnings.join("\n");
  assert.match(text, /"\.\.\/tsconfig\.shared\.json", which is not in this repo/);
  assert.match(text, /broken\/tsconfig\.json is not valid JSON/);
  assert.match(text, /references "\.\/missing"/);
  assert.match(text, /"@tsconfig\/node20\/tsconfig\.json".*npm package/);
});

test("loadConfigs reads only the configs the code files need", async () => {
  const layout = {
    "tsconfig.json": json({ extends: "./tsconfig.base.json" }),
    "tsconfig.base.json": "{}",
    "tsconfig.unrelated.json": "{}",
    "docs/tsconfig.json": "{}",
    "src/a.ts": "",
    "src/deep/b.ts": "",
  };
  const requested = [];
  const { texts } = await loadConfigs(Object.keys(layout), ["src/a.ts", "src/deep/b.ts"], async (paths) => {
    requested.push(...paths);
    return new Map(paths.map((p) => [p, layout[p]]));
  });
  assert.deepEqual([...texts.keys()].sort(), ["tsconfig.base.json", "tsconfig.json"]);
  assert.deepEqual(requested.sort(), ["tsconfig.base.json", "tsconfig.json"]);
});

test("loadConfigs reports a config that could not be downloaded", async () => {
  const { warnings } = await loadConfigs(["tsconfig.json", "a.ts"], ["a.ts"], async () => new Map());
  assert.match(warnings.join("\n"), /tsconfig\.json could not be downloaded/);
});

// --- second review ------------------------------------------------------------------------

test("hostile include patterns finish quickly (no regex backtracking)", () => {
  const deep = Array.from({ length: 30 }, (_, i) => `d${i}`).join("/");
  const stars = (n) => Array(n).fill("**").join("/");
  const layout = {
    "tsconfig.json": json({
      include: [
        `${stars(7)}/nomatch/*.ts`,
        `${Array(12).fill("**/x*").join("/")}/*.ts`,
        `${"*a".repeat(40)}*b/**/*.ts`,
      ],
      exclude: [`${stars(20)}/never`],
      compilerOptions: { paths: { "@/*": ["./*"] } },
    }),
    [`${deep}/x.ts`]: 'import y from "@/y";',
    "y.ts": "export default 1;",
    [`${"a".repeat(60)}/z.ts`]: "",
  };
  const started = performance.now();
  const { configFor } = createConfigLookup(new Map([["tsconfig.json", layout["tsconfig.json"]]]));
  for (const file of Object.keys(layout).filter((p) => p.endsWith(".ts"))) configFor(file);
  const ms = performance.now() - started;
  // The regex version took about 360 ms for the first pattern alone; leave room for slow CI machines.
  assert.ok(ms < 200, `matching took ${ms.toFixed(1)} ms`);
});

test("the worst config possible stays fast on 600 deep files, and the budget stops it", () => {
  const seg = "*a*b*c*d*e*f*g*h";
  const pattern = Array.from({ length: 31 }, (_, i) => (i % 2 ? "**" : seg)).join("/") + "/*.ts";
  const patterns = Array.from({ length: 1000 }, (_, i) => pattern + i);
  const files = Array.from({ length: 600 }, (_, i) =>
    Array.from({ length: 30 }, (_, d) => "abcdefgh".repeat(8) + d).join("/") + `/f${i}.ts`,
  );
  const started = performance.now();
  const lookup = createConfigLookup(new Map([["tsconfig.json", json({ include: patterns, exclude: patterns })]]));
  for (const file of files) lookup.configFor(file);
  const ms = performance.now() - started;
  // One budget for the whole graph bounds the work; leave room for slow CI machines.
  assert.ok(ms < 3000, `took ${ms.toFixed(0)} ms`);
  assert.ok(lookup.budget.used <= lookup.budget.limit + 4096);
});

test("an include pattern too long to match safely is ignored with a warning", async () => {
  const { graph } = await graphFor({
    "tsconfig.json": json({ include: [`${"a/".repeat(2000)}*.ts`, "src"] }),
    "src/a.ts": "",
  });
  assert.match(graph.warnings.join("\n"), /too long to match safely/);
});

test("nx/angular: files reached only through imports from src/main.ts use tsconfig.app.json", async () => {
  const { graph, configs, contents } = await graphFor(NX_ANGULAR);
  const lookup = configLookup(contents, configs);
  assert.deepEqual(target(graph, "apps/shop/src/app/app.component.ts").sort(), [
    "apps/shop/src/app/header/header.component.ts",
    "libs/ui/src/index.ts",
  ]);
  assert.deepEqual(target(graph, "apps/shop/src/app/header/header.component.ts"), ["libs/data/src/lib/cart.ts"]);
  assert.equal(lookup.configFor("apps/shop/src/main.ts").path, "apps/shop/tsconfig.app.json");
  // Not listed and imported by nothing, so no config owns it, as in TypeScript.
  assert.equal(lookup.configFor("apps/shop/src/tools/unused.ts"), null);
  assert.equal(lookup.configFor("apps/shop/src/app/app.component.ts").path, "apps/shop/tsconfig.app.json");
});

test("nx/angular: matches TypeScript", (t) => assertMatchesTypeScript(t, NX_ANGULAR));

test("workspace exports: wildcard, plain string, conditions, and same-named packages", async () => {
  const { graph } = await graphFor(WORKSPACE_EXPORTS);
  assert.deepEqual(target(graph, "templates/a/apps/web/src/page.ts"), ["templates/a/apps/web/src/lib/a.ts"]);
  assert.deepEqual(target(graph, "templates/b/apps/site/app/main.ts"), ["templates/b/apps/site/app/util/b.ts"]);
  assert.deepEqual(target(graph, "templates/c/packages/kit/index.ts"), ["templates/c/packages/kit/ui/c.ts"]);
  assert.deepEqual(graph.warnings, []);
});

test("workspace exports: matches TypeScript", (t) => assertMatchesTypeScript(t, WORKSPACE_EXPORTS));

test("baseUrl alone doesn't block bundler aliases: unmatched imports fall back to the old guesses", async () => {
  const { graph } = await graphFor({
    "tsconfig.json": json({ compilerOptions: { baseUrl: "." } }),
    "vite.config.ts": "export default { resolve: { alias: { '@': '/src' } } };",
    "src/main.ts": 'import { App } from "@/App";\nimport { env } from "src/env";',
    "src/App.ts": "export const App = 1;",
    "src/env.ts": "export const env = 1;",
  });
  assert.deepEqual(target(graph, "src/main.ts").sort(), ["src/App.ts", "src/env.ts"]);
});

test("a matched paths pattern settles the import, with no guessing after it", async () => {
  const { graph } = await graphFor({
    "tsconfig.json": json({ compilerOptions: { paths: { "@/*": ["./lib/*"] } } }),
    "src/main.ts": 'import { App } from "@/App";',
    "src/App.ts": "export const App = 1;",
  });
  assert.deepEqual(target(graph, "src/main.ts"), []);
});

test("checkJs turns on allowJs when allowJs isn't set", async () => {
  const { graph, configs } = await graphFor(CHECK_JS);
  assert.deepEqual(target(graph, "src/app.js"), ["lib/helper.js"]);
  assert.equal(createConfigLookup(configs.texts).configFor("src/app.js").path, "tsconfig.json");
  const config = JSON.parse(CHECK_JS["tsconfig.json"]);
  config.compilerOptions.allowJs = false;
  const off = await graphFor({ ...CHECK_JS, "tsconfig.json": json(config) });
  assert.equal(createConfigLookup(off.configs.texts).configFor("src/app.js"), null);
});

test("checkJs: matches TypeScript", (t) => assertMatchesTypeScript(t, CHECK_JS));

test("a .js-stripped name never matches a folder index (chart.js is not src/chart/)", async () => {
  const { graph } = await graphFor(STRIPPED_NAME);
  assert.deepEqual(target(graph, "src/main.ts"), ["src/util/format.ts"]);
});

test("stripped name: matches TypeScript", (t) => assertMatchesTypeScript(t, STRIPPED_NAME));

// --- include / exclude against TypeScript on random patterns -----------------------------

// Seeded random include/exclude patterns over a tree with the awkward cases (hidden folders and
// files, node_modules, minified files, .d.ts, .mjs/.cts, deep folders). For each config,
// TypeScript's own parser lists the files it includes, and the lookup must agree exactly.
test("include/exclude matching agrees with TypeScript on 300 random configs", (t) => {
  if (!ts) return t.skip("typescript is not installed");
  const tree = [
    "x.ts", "src/a.ts", "src/b.tsx", "src/c.d.ts", "src/h.js", "src/i.jsx", "src/g.min.js", "src/.r.ts",
    "src/u.v.w.ts", "src/lib/d.ts", "src/lib/s.min.js", "src/lib/deep/e.ts", "src/lib/deep/deeper/t.ts",
    "src/.hidden/f.ts", "src/node_modules/l.ts", "node_modules/pkg/k.ts", ".github/j.ts",
    "test/m.spec.ts", "test/n.test.tsx", "scripts/o.mjs", "scripts/p.cts", "build/v.ts", "dist/w.js",
  ];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "repobrowser-glob-"));
  try {
    for (const p of tree) {
      fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
      fs.writeFileSync(path.join(dir, p), "");
    }
    let seed = 42;
    const rand = (n) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    const pick = (list) => list[rand(list.length)];
    const parts = ["src", "lib", "deep", "test", "scripts", "**", "**", "*", "*.ts", "*.js", "*.min.js", "?.ts",
      "*.spec.ts", "*.d.ts", ".hidden", "node_modules", "a*", "x.ts", "*.*", "*e*", "dist", ".github", "*.tsx"];
    const pattern = () => Array.from({ length: 1 + rand(4) }, () => pick(parts)).join("/");
    for (let n = 0; n < 300; n++) {
      const config = {
        compilerOptions: { allowJs: rand(2) === 1, noEmit: true },
        include: Array.from({ length: 1 + rand(3) }, pattern),
        ...(rand(2) ? { exclude: Array.from({ length: 1 + rand(2) }, pattern) } : {}),
      };
      const parsed = ts.parseJsonConfigFileContent(config, ts.sys, dir);
      const expected = new Set(parsed.fileNames.map((f) => path.relative(dir, f)));
      const { configFor } = createConfigLookup(new Map([["tsconfig.json", JSON.stringify(config)]]));
      const actual = new Set(tree.filter((f) => configFor(f)));
      assert.deepEqual([...actual].sort(), [...expected].sort(), JSON.stringify(config));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("parses configs with a byte order mark, and leaves commas and slashes inside strings alone", async () => {
  const { graph } = await graphFor({
    "tsconfig.json": `\uFEFF{
      "compilerOptions": {
        "paths": { "@/*": ["./src/*"], "a,}": ["./x/*"], "//not-a-comment/*": ["./src/*"], },
      },
    }`,
    "src/main.ts": 'import { b } from "@/b";\nimport { c } from "//not-a-comment/c";',
    "src/b.ts": "export const b = 1;",
    "src/c.ts": "export const c = 1;",
  });
  assert.deepEqual(target(graph, "src/main.ts").sort(), ["src/b.ts", "src/c.ts"]);
  assert.deepEqual(graph.warnings, []);
});

test("JSONC parsing matches TypeScript on 3,000 random configs, and a 6 MB config parses quickly", () => {
  const ts = createRequire(import.meta.url)("typescript");
  let seed = 42;
  const rand = (k) => ((seed = (seed * 1103515245 + 12345) % 2147483648), seed % k);
  const pick = (xs) => xs[rand(xs.length)];
  const gap = () => pick(["", " ", "\n", "\t", " /* c */ ", "// c\n", "/* a, } */", "\n// x, ]\n  "]);
  const str = () => JSON.stringify(pick(["a", "a,}", "//x", "/*y*/", 'q"q', "b\\", "#/*", ","]));
  const value = (depth) => {
    const r = rand(depth > 2 ? 2 : 4);
    if (r === 0) return str();
    if (r === 1) return pick(["1", "true", "null"]);
    const items = Array.from({ length: rand(4) }, () => (r === 2 ? `${gap()}${str()}${gap()}:${gap()}${value(depth + 1)}` : `${gap()}${value(depth + 1)}`));
    const close = items.length && rand(2) ? `,${gap()}` : gap();
    return r === 2 ? `{${items.join(",")}${close}}` : `[${items.join(",")}${close}]`;
  };
  for (let i = 0; i < 3000; i++) {
    const text = `${gap()}{${gap()}"compilerOptions":${gap()}${value(0)}${rand(2) ? "," : ""}${gap()}}${gap()}`;
    const theirs = ts.parseConfigFileTextToJson("tsconfig.json", text);
    if (theirs.error) continue;
    assert.deepEqual(parseJsonc(text), theirs.config, text);
  }
  const big = `{ "compilerOptions": { "paths": {${Array.from({ length: 200_000 }, (_, i) => `"@k${i}/*": ["./src/${i}/*"], // ${i}`).join("\n")}\n} } }`;
  const started = performance.now();
  assert.equal(Object.keys(parseJsonc(big).compilerOptions.paths).length, 200_000);
  assert.ok(performance.now() - started < 1500, `took ${Math.round(performance.now() - started)} ms`);
});

test("an include ending in ** or with .. after ** is rejected, as TypeScript does", async () => {
  const { graph, configs, contents } = await graphFor({
    "tsconfig.json": json({ include: ["src/**", "lib/**/../other"], compilerOptions: { paths: { "@/*": ["./src/*"] } } }),
    "src/a.ts": 'import b from "@/b";',
    "src/b.ts": "export default 1;",
  });
  assert.equal(configLookup(contents, configs).configFor("src/a.ts"), null);
  assert.match(graph.warnings.join("\n"), /"src\/\*\*" that TypeScript rejects/);
  assert.match(graph.warnings.join("\n"), /"lib\/\*\*\/\.\.\/other" that TypeScript rejects/);
});

// --- beyond the review --------------------------------------------------------------------

test("a matched paths pattern doesn't fall back to baseUrl", async () => {
  const { graph } = await graphFor(PATHS_FINAL);
  assert.deepEqual(target(graph, "src/main.ts"), ["other/b.ts"]);
});

test("paths final: matches TypeScript", (t) => assertMatchesTypeScript(t, PATHS_FINAL));

test("oversized configs are not downloaded, and one huge config doesn't stop the others", async () => {
  const layout = {
    "tsconfig.json": json({ compilerOptions: { paths: { "@/*": ["./src/*"] } } }),
    "src/tsconfig.json": json({ extends: "../tsconfig.json" }),
    "src/a.ts": 'import b from "@/b";',
    "src/b.ts": "",
  };
  const requested = [];
  const configs = await loadConfigs(Object.keys(layout), ["src/a.ts", "src/b.ts"], async (paths) => {
    requested.push(...paths);
    return new Map(paths.map((p) => [p, layout[p]]));
  }, { sizes: new Map([["src/tsconfig.json", 50 * 1024 * 1024], ["tsconfig.json", 80]]) });
  // The budget is charged by size first, so the 50 MB file is never requested.
  assert.deepEqual(requested, ["tsconfig.json"]);
  assert.match(configs.warnings.join("\n"), /src\/tsconfig\.json is too large to read within this graph's work budget/);
  assert.ok(!configs.budget.exhausted, "skipping it used none of the budget");
});

// --- third review (26 Dec) ----------------------------------------------------------------

test("replacing * is capped: a small config can't build huge paths", async () => {
  const long = "a".repeat(900);
  // Every result is checked before it is built.
  assert.equal(expandStar("*".repeat(1000), long, true), null);
  assert.equal(expandStar(`./${"x".repeat(MAX_PATH_LENGTH)}/*`, "y"), null);
  assert.equal(expandStar("src/*", long), `src/${long}`);
  assert.equal(expandStar("src/*", `${long}${long}`), null);
  const started = performance.now();
  const { graph } = await graphFor({
    "tsconfig.json": json({
      compilerOptions: { paths: { "*": ["*", "*/*"], "#*": [`${"*".repeat(1000)}`] }, baseUrl: "." },
    }),
    "src/a.ts": `import x from "${"b".repeat(5000)}";\nimport y from "#${"c".repeat(1000)}";\nimport z from "src/b";`,
    "src/b.ts": "export default 1;",
  });
  assert.ok(performance.now() - started < 500);
  assert.deepEqual(target(graph, "src/a.ts"), ["src/b.ts"]);
});

test("the include check looks at the length before anything else", async () => {
  const hostile = "**/".repeat(50_000) + "../x";
  const started = performance.now();
  const { graph } = await graphFor({
    "tsconfig.json": json({ include: [hostile, "src"], exclude: [hostile] }),
    "src/a.ts": "",
  });
  assert.ok(performance.now() - started < 200, "a 150 KB pattern is rejected by its length");
  assert.match(graph.warnings.join("\n"), /too long to match safely/);
});

test("relative .js imports find what main finds: Button.jsx, and utils.js over utils.d.ts", async () => {
  const { graph } = await graphFor({
    "src/app.js": 'import Button from "./Button.js";\nimport { u } from "./utils.js";',
    "src/Button.jsx": "export default 1;",
    "src/utils.js": "export const u = 1;",
    "src/utils.d.ts": "export declare const u: number;",
  });
  assert.deepEqual(target(graph, "src/app.js").sort(), ["src/Button.jsx", "src/utils.js"]);
});

// main's lookup for a relative import, copied from main's lib/deps.js, so this test pins the
// new resolver to it.
const MAIN_EXTS = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte", ".d.ts"];
const MAIN_INDEX = ["/index.ts", "/index.tsx", "/index.js", "/index.jsx", "/index.mjs"];
function mainLookup(files, base) {
  const tryJs = (b) => MAIN_EXTS.map((e) => b + e).find((p) => files.has(p)) ?? MAIN_INDEX.map((e) => b + e).find((p) => files.has(p)) ?? null;
  return tryJs(base.replace(/\.(js|jsx|mjs)$/, "")) ?? tryJs(base);
}

test("relative imports match main exactly on 2,000 random file sets", async () => {
  const candidates = ["x", "x.ts", "x.tsx", "x.js", "x.jsx", "x.mjs", "x.cjs", "x.vue", "x.d.ts", "x/index.ts", "x/index.js", "x/index.tsx", "x.js/index.ts"];
  const specs = ["./x", "./x.js", "./x.jsx", "./x.mjs", "./x.cjs", "./x.ts", "./x/index", "./x.d.ts", "./x.vue"];
  let seed = 7;
  const rand = (n) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  let viaFolderIndex = 0;
  for (let n = 0; n < 2000; n++) {
    const present = candidates.filter(() => rand(3) === 0).map((p) => `src/${p}`);
    const spec = specs[rand(specs.length)];
    const answer = mainLookup(new Set(present), `src/${spec.slice(2)}`);
    if (answer?.startsWith("src/x/index")) viaFolderIndex++;
    const contents = new Map([...present.map((p) => [p, ""]), ["src/app.ts", `import v from "${spec}";`]]);
    const ours = buildImportGraph(contents).edges.find((e) => e.from === "src/app.ts")?.to ?? null;
    assert.equal(ours, answer === "src/app.ts" ? null : answer, `${spec} with ${present.join(", ") || "nothing"}`);
  }
  assert.ok(viaFolderIndex > 0, "folder indexes reached from a relative .js import are covered");
});

test("one budget covers loading and matching, and running out falls back with one warning", async () => {
  const layout = { "tsconfig.json": json({ compilerOptions: { paths: { "@/*": ["./src/*"] } } }), "src/a.ts": 'import b from "@/b";', "src/b.ts": "" };
  const budget = createBudget(400);
  const configs = await loadConfigs(Object.keys(layout), ["src/a.ts", "src/b.ts"], async (paths) => new Map(paths.map((p) => [p, layout[p]])), { budget });
  assert.ok(budget.used > 0, "loading spent from the budget");
  const graph = buildImportGraph(new Map([["src/a.ts", layout["src/a.ts"]], ["src/b.ts", ""]]), undefined, configs);
  assert.equal(graph.warnings.filter((w) => /work budget/.test(w)).length, 1);
  // With enough budget the same layout resolves through the alias.
  const roomy = (await graphFor(layout)).graph;
  assert.deepEqual(target(roomy, "src/a.ts"), ["src/b.ts"]);
});

test("a huge paths map that uses up the budget while resolving still gives the warning", async () => {
  const paths = Object.fromEntries(Array.from({ length: 50_000 }, (_, i) => [`@k${i}/*`, [`./src/${i}/*`]]));
  const files = Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`src/f${i}.ts`, `import x from "@k${i}/y";`]));
  const layout = { "tsconfig.json": json({ compilerOptions: { paths } }), ...files };
  const started = performance.now();
  const { graph, configs, contents } = await graphFor(layout);
  assert.ok(!configs.budget.exhausted, "loading alone fits");
  assert.equal(graph.warnings.filter((w) => /work budget/.test(w)).length, 1, "resolving ran it out");
  assert.ok(performance.now() - started < 5000, `took ${Math.round(performance.now() - started)} ms`);
  // Building again from the same loaded configs starts from the loading cost, not from where
  // the first graph stopped, so it gives the same graph.
  assert.deepEqual(buildImportGraph(contents, undefined, configs), graph);
});

test("a paths pattern with thousands of targets stays inside the budget", async () => {
  const targets = Array.from({ length: 10_000 }, (_, i) => `./s${i}/*`);
  const files = Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`src/f${i}.ts`, `import a from "@/a${i}"; import b from "@/b${i}";`]));
  const started = performance.now();
  const { graph } = await graphFor({ "tsconfig.json": json({ compilerOptions: { paths: { "@/*": targets } } }), ...files });
  assert.equal(graph.warnings.filter((w) => /work budget/.test(w)).length, 1);
  assert.ok(performance.now() - started < 5000, `took ${Math.round(performance.now() - started)} ms`);
});

test("the budget warning comes first, so the 20-warning cap never hides it", async () => {
  const layout = {
    // 30 references that aren't in the repo give 30 warnings; 10,000 targets run the budget out.
    "tsconfig.json": json({ files: [], references: [...Array.from({ length: 30 }, (_, i) => ({ path: `./missing${i}` })), { path: "./app" }] }),
    "app/tsconfig.json": json({ include: ["../src/**/*.ts"], compilerOptions: { paths: { "@/*": Array.from({ length: 10_000 }, (_, i) => `./s${i}/*`) } } }),
    ...Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`src/f${i}.ts`, `import a from "@/a${i}";`])),
  };
  const { graph } = await graphFor(layout);
  assert.equal(graph.warnings.length, 20);
  assert.match(graph.warnings[0], /work budget/);
});

test("a config with 100,000 references is read once, not once per file", async () => {
  const layout = {
    "tsconfig.json": json({ files: [], references: Array.from({ length: 100_000 }, (_, i) => ({ path: i % 2 ? "./app" : `./missing${i}` })) }),
    "app/tsconfig.json": json({ include: ["**/*.ts"], compilerOptions: { paths: { "@/*": ["../src/*"] } } }),
    "app/a.ts": 'import b from "@/b";',
    "src/b.ts": "",
    ...Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`src/d${i % 30}/f${i}.ts`, ""])),
  };
  const started = performance.now();
  const { graph } = await graphFor(layout);
  assert.deepEqual(target(graph, "app/a.ts"), ["src/b.ts"]);
  // Complete, not cut short: walking the list once per file would run the budget out.
  assert.ok(!graph.warnings.some((w) => /work budget/.test(w)), graph.warnings.filter((w) => /budget/.test(w)).join("\n"));
  assert.ok(performance.now() - started < 5000, `took ${Math.round(performance.now() - started)} ms`);
});

test("a workspace package with a huge exports map, extended by many configs, stays inside the budget", async () => {
  const exportsMap = Object.fromEntries(Array.from({ length: 100_000 }, (_, i) => [`./c${i}/*`, `./c${i}/*.json`]));
  const layout = { "packages/cfg/package.json": json({ name: "@x/cfg", exports: exportsMap }) };
  for (let i = 0; i < 500; i++) {
    layout[`a${i}/tsconfig.json`] = json({ extends: `@x/cfg/missing${i}` });
    layout[`a${i}/f.ts`] = "";
  }
  const started = performance.now();
  const { graph } = await graphFor(layout);
  assert.ok(graph.warnings.some((w) => /work budget/.test(w)), graph.warnings.join("\n"));
  assert.ok(performance.now() - started < 5000, `took ${Math.round(performance.now() - started)} ms`);
});

test("deeply nested package exports in an extended package don't overflow the stack", async () => {
  const deep = (n) => '{"default":'.repeat(n) + '"./tsconfig.json"' + "}".repeat(n);
  for (const n of [3, 50_000]) {
    const layout = {
      "packages/config/package.json": `{"name":"@acme/config","exports":${deep(n)}}`,
      "packages/config/tsconfig.json": json({ compilerOptions: { paths: { "@/*": ["../../app/src/*"] } } }),
      "app/tsconfig.json": json({ extends: "@acme/config" }),
      "app/src/a.ts": 'import b from "@/b";',
      "app/src/b.ts": "",
    };
    const { graph } = await graphFor(layout);
    // Shallow nesting is followed; past the depth limit the extends is skipped with a warning.
    if (n === 3) assert.deepEqual(target(graph, "app/src/a.ts"), ["app/src/b.ts"]);
    else assert.ok(graph.warnings.some((w) => /extends/.test(w)), graph.warnings.join("\n"));
  }
});

test("a repo with thousands of chained configs and references stays inside the budget", async () => {
  const layout = {};
  for (let i = 0; i < 3000; i++) {
    layout[`c${i}/tsconfig.json`] = json({
      extends: i ? `../c${i - 1}/tsconfig.json` : undefined,
      references: [{ path: `../c${(i + 1) % 3000}` }, { path: `../c${(i + 7) % 3000}` }],
      include: Array.from({ length: 50 }, (_, k) => `**/*${k}*/**/*.ts`),
    });
    layout[`c${i}/src/f.ts`] = 'import x from "@/x";';
  }
  const started = performance.now();
  let downloads = 0;
  const all = Object.keys(layout);
  const code = all.filter((p) => p.endsWith(".ts"));
  const configs = await loadConfigs(all, code, async (paths) => {
    downloads += paths.length;
    return new Map(paths.map((p) => [p, layout[p]]));
  });
  const graph = buildImportGraph(new Map(code.map((p) => [p, layout[p]])), undefined, configs);
  assert.ok(performance.now() - started < 5000, `took ${Math.round(performance.now() - started)} ms`);
  // The budget caps downloads at 1,000 (20,000 units each), and says so once.
  assert.ok(downloads <= 1000, `${downloads} downloads`);
  assert.ok(configs.budget.exhausted);
  assert.equal(graph.warnings.filter((w) => /work budget/.test(w)).length, 1);
});
