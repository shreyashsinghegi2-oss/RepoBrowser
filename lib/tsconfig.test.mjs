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
import { loadConfigs, createConfigLookup } from "./tsconfig.js";
import {
  MONOREPO,
  VITE,
  EXTENDS_CHAIN,
  OWNERSHIP,
  NX_ANGULAR,
  WORKSPACE_EXPORTS,
  CHECK_JS,
  STRIPPED_NAME,
  PACKAGE_IMPORTS,
  PATHS_FINAL,
  WORKSPACE_IMPORTS,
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

test("the worst config the limits allow stays fast on 600 deep files", () => {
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
  assert.ok(ms < 2000, `took ${ms.toFixed(0)} ms`);
  assert.match([...lookup.warnings].join("\n"), /lists 1000 include patterns; only the first 64 were used/);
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

test("package.json imports (#name) resolve in nodenext/bundler modes, not in node10", async () => {
  const { graph } = await graphFor(PACKAGE_IMPORTS);
  assert.deepEqual(target(graph, "packages/server/src/main.ts").sort(), [
    "packages/server/src/config.ts",
    "packages/server/src/db/index.ts",
    "packages/server/src/utils/format.ts",
  ]);
  assert.deepEqual(target(graph, "packages/legacy/main.ts"), []);
});

test("package.json imports: matches TypeScript", (t) => assertMatchesTypeScript(t, PACKAGE_IMPORTS));

test("a matched paths pattern doesn't fall back to baseUrl", async () => {
  const { graph } = await graphFor(PATHS_FINAL);
  assert.deepEqual(target(graph, "src/main.ts"), ["other/b.ts"]);
});

test("paths final: matches TypeScript", (t) => assertMatchesTypeScript(t, PATHS_FINAL));

test("oversized configs are not downloaded", async () => {
  const requested = [];
  const { warnings } = await loadConfigs(["tsconfig.json", "a.ts"], ["a.ts"], async (paths) => {
    requested.push(...paths);
    return new Map(paths.map((p) => [p, "{}"]));
  }, { sizes: new Map([["tsconfig.json", 50 * 1024 * 1024]]) });
  assert.deepEqual(requested, []);
  assert.match(warnings.join("\n"), /tsconfig\.json is larger than 256 KB/);
});

test("imports of workspace packages by name follow their exports, main, and nothing outside the repo", async () => {
  const { graph } = await graphFor(WORKSPACE_IMPORTS);
  assert.deepEqual(target(graph, "apps/web/src/page.tsx").sort(), [
    "packages/api/src/index.ts",
    "packages/icons/src/star.ts",
    "packages/legacy/lib/main.ts",
    "packages/ui/src/button.tsx",
    "packages/ui/src/index.ts",
  ]);
});

test("workspace package imports: matches TypeScript", (t) => assertMatchesTypeScript(t, WORKSPACE_IMPORTS));
