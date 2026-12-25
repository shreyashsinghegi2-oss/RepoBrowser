// Run with: npm test (node --test "lib/*.test.mjs"; needs Node 22, as in the Dockerfile)
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildImportGraph } from "./deps.js";

const graph = (files, configs) =>
  buildImportGraph(new Map(Object.entries(files)), undefined, configs && new Map(Object.entries(configs)));

const hasEdge = (g, from, to) => g.edges.some((e) => e.from === from && e.to === to);

test("resolves a paths alias from tsconfig.json (issue #6 fixture)", () => {
  const g = graph(
    {
      "apps/web/src/page.tsx": 'import { Button } from "@ui/button";',
      "packages/ui/src/button.tsx": "export const Button = () => null;",
    },
    { "tsconfig.json": '{ "compilerOptions": { "paths": { "@ui/*": ["packages/ui/src/*"] } } }' },
  );
  assert.ok(hasEdge(g, "apps/web/src/page.tsx", "packages/ui/src/button.tsx"));
});

test("resolves non-relative imports against baseUrl", () => {
  const g = graph(
    {
      "src/app.ts": 'import { Header } from "components/Header";',
      "src/components/Header.tsx": "export const Header = 1;",
    },
    { "tsconfig.json": '{ "compilerOptions": { "baseUrl": "src" } }' },
  );
  assert.ok(hasEdge(g, "src/app.ts", "src/components/Header.tsx"));
});

test("follows extends one level and accepts comments and trailing commas", () => {
  const g = graph(
    {
      "apps/web/main.ts": 'import { db } from "@core/db";',
      "libs/core/src/db/index.ts": "export const db = 1;",
    },
    {
      "tsconfig.base.json": `{
        // shared settings
        "compilerOptions": {
          "baseUrl": ".", /* repo root */
          "paths": { "@core/*": ["libs/core/src/*"], },
        },
      }`,
      "apps/web/tsconfig.json": '{ "extends": "../../tsconfig.base.json" }',
    },
  );
  assert.ok(hasEdge(g, "apps/web/main.ts", "libs/core/src/db/index.ts"));
});

test("uses the nearest config, so the same alias can point to different folders", () => {
  const g = graph(
    {
      "a/src/x.ts": 'import y from "@/y";',
      "a/src/y.ts": "export default 1;",
      "b/lib/x.ts": 'import y from "@/y";',
      "b/lib/y.ts": "export default 2;",
    },
    {
      "a/tsconfig.json": '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }',
      "b/jsconfig.json": '{ "compilerOptions": { "paths": { "@/*": ["./lib/*"] } } }',
    },
  );
  assert.ok(hasEdge(g, "a/src/x.ts", "a/src/y.ts"));
  assert.ok(hasEdge(g, "b/lib/x.ts", "b/lib/y.ts"));
  assert.ok(!hasEdge(g, "a/src/x.ts", "b/lib/y.ts"));
});

test("resolves an exact (non-wildcard) paths key", () => {
  const g = graph(
    {
      "web/main.ts": 'import cfg from "app-config";',
      "config/index.ts": "export default {};",
    },
    { "tsconfig.json": '{ "compilerOptions": { "paths": { "app-config": ["config/index.ts"] } } }' },
  );
  assert.ok(hasEdge(g, "web/main.ts", "config/index.ts"));
});

test("keeps the existing @/ and src/ guesses when no config is given", () => {
  const g = graph({
    "src/a.ts": 'import b from "@/b";',
    "src/b.ts": "export default 1;",
  });
  assert.ok(hasEdge(g, "src/a.ts", "src/b.ts"));
});

test("ignores a broken config instead of throwing", () => {
  const g = graph(
    { "src/a.ts": 'import b from "./b";', "src/b.ts": "export default 1;" },
    { "tsconfig.json": "{ not json" },
  );
  assert.ok(hasEdge(g, "src/a.ts", "src/b.ts"));
});
