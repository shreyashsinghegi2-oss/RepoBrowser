// Repository layouts used by lib/tsconfig.test.mjs. Each is a map of path -> file text.

const json = (value) => JSON.stringify(value, null, 2);

// A Turborepo-style monorepo: shared configs live in a workspace package and are extended by
// package name, one of them with ${configDir}, and two apps use the same alias for different folders.
export const MONOREPO = {
  "package.json": json({ name: "acme", private: true, workspaces: ["apps/*", "packages/*"] }),
  "packages/typescript-config/package.json": json({ name: "@repo/typescript-config", version: "0.0.0" }),
  "packages/typescript-config/base.json": `{
    // shared by every package
    "compilerOptions": { "strict": true, "module": "esnext", "moduleResolution": "bundler", "skipLibCheck": true },
  }`,
  "packages/typescript-config/nextjs.json": json({
    extends: "./base.json",
    compilerOptions: { jsx: "preserve", allowJs: true, paths: { "@/*": ["${configDir}/src/*"] } },
    include: ["${configDir}/src"],
  }),
  "packages/ui/package.json": json({ name: "@repo/ui", version: "0.0.0" }),
  "packages/ui/tsconfig.json": json({
    extends: "@repo/typescript-config/base.json",
    compilerOptions: { jsx: "react-jsx", baseUrl: ".", paths: { "@ui/*": ["src/*"] } },
    include: ["src"],
  }),
  "packages/ui/src/button.tsx": 'import { cn } from "@ui/lib/cn";\nexport const Button = cn;',
  "packages/ui/src/lib/cn.ts": "export const cn = 1;",
  "apps/web/package.json": json({ name: "web", version: "0.0.0" }),
  "apps/web/tsconfig.json": json({ extends: "@repo/typescript-config/nextjs.json" }),
  "apps/web/src/app/page.tsx": 'import { Hero } from "@/components/hero";\nimport { env } from "@/env";\nimport { Button } from "@ui/button";',
  "apps/web/src/components/hero.tsx": "export const Hero = 1;",
  "apps/web/src/env.js": "export const env = {};",
  "apps/docs/package.json": json({ name: "docs", version: "0.0.0" }),
  "apps/docs/tsconfig.json": json({
    extends: "@repo/typescript-config/nextjs.json",
    compilerOptions: { paths: { "@/*": ["./content/*"] } },
    include: ["content", "src"],
  }),
  "apps/docs/src/page.tsx": 'import { intro } from "@/intro";',
  "apps/docs/content/intro.ts": "export const intro = 1;",
  "apps/docs/src/intro.ts": "export const intro = 2;",
};

// The layout `npm create vite` generates today: a solution tsconfig.json with no files of its
// own that references one config for the app and one for vite.config.ts.
export const VITE = {
  "tsconfig.json": json({ files: [], references: [{ path: "./tsconfig.app.json" }, { path: "./tsconfig.node.json" }] }),
  "tsconfig.app.json": json({
    compilerOptions: {
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "bundler",
      jsx: "react-jsx",
      noEmit: true,
      paths: { "@components/*": ["./src/components/*"], "@lib": ["./src/lib/index.ts"] },
    },
    include: ["src"],
  }),
  "tsconfig.node.json": json({
    compilerOptions: { target: "ES2023", module: "ESNext", moduleResolution: "bundler", noEmit: true },
    include: ["vite.config.ts"],
  }),
  "src/main.tsx": 'import { App } from "@components/App";\nimport { api } from "@lib";',
  "src/components/App.tsx": "export const App = 1;",
  "src/lib/index.ts": "export const api = 1;",
  "vite.config.ts": 'import { defineConfig } from "vite";\nexport default defineConfig;',
};

// A chain of relative extends: baseUrl set two levels up, an extension-less extends, an
// extends array where the later entry wins, and a child whose paths replace the inherited ones.
export const EXTENDS_CHAIN = {
  "tsconfig.base.json": json({ compilerOptions: { module: "esnext", moduleResolution: "bundler", baseUrl: ".", paths: { "@shared/*": ["shared/*"] } } }),
  "config/tsconfig.lib.json": json({ extends: "../tsconfig.base.json", compilerOptions: { strict: true } }),
  "config/tsconfig.vendor-paths.json": json({ compilerOptions: { paths: { "@shared/*": ["vendor/shared/*"] } } }),
  "shared/log.ts": "export const log = 1;",
  "vendor/shared/log.ts": "export const log = 2;",
  "packages/api/tsconfig.json": json({ extends: "../../config/tsconfig.lib", include: ["src"] }),
  "packages/api/src/index.ts": 'import { log } from "@shared/log";',
  "packages/worker/tsconfig.json": json({ extends: ["../../config/tsconfig.lib.json", "../../config/tsconfig.vendor-paths.json"] }),
  "packages/worker/main.ts": 'import { log } from "@shared/log";',
  "packages/web/tsconfig.json": json({ extends: "../../config/tsconfig.lib.json", compilerOptions: { paths: { "@web/*": ["packages/web/src/*"] } } }),
  "packages/web/src/app.ts": 'import { log } from "@shared/log";\nimport { page } from "@web/page";',
  "packages/web/src/page.ts": "export const page = 1;",
};

// Since TypeScript 5.6 a file that its nearest config does not include belongs to the next
// config further up; include/exclude decide ownership, and .js files need allowJs.
export const OWNERSHIP = {
  "tsconfig.json": json({ compilerOptions: { module: "esnext", moduleResolution: "bundler", paths: { "#root/*": ["./lib/*"] } } }),
  "lib/util.ts": "export const util = 1;",
  "app/tsconfig.json": json({
    compilerOptions: { module: "esnext", moduleResolution: "bundler", paths: { "#root/*": ["./src/*"] } },
    include: ["src"],
    exclude: ["src/**/*.spec.ts"],
  }),
  "app/src/util.ts": "export const util = 2;",
  "app/src/main.ts": 'import { util } from "#root/util";',
  "app/src/main.spec.ts": 'import { util } from "#root/util";',
  "app/scripts/seed.ts": 'import { util } from "#root/util";',
  "app/src/legacy.js": 'import { util } from "#root/util";',
};

// An Nx workspace with an Angular app: each project's tsconfig.json is a solution file that
// only references tsconfig.app.json / tsconfig.spec.json, and tsconfig.app.json lists just
// src/main.ts. Every other app file belongs to it because main.ts imports it.
export const NX_ANGULAR = {
  "package.json": json({ name: "shop-workspace", private: true }),
  "nx.json": json({ npmScope: "shop" }),
  "tsconfig.base.json": json({
    compileOnSave: false,
    compilerOptions: {
      module: "esnext",
      moduleResolution: "bundler",
      target: "es2022",
      baseUrl: ".",
      paths: { "@shop/ui": ["libs/ui/src/index.ts"], "@shop/data/*": ["libs/data/src/lib/*"] },
    },
  }),
  "apps/shop/tsconfig.json": json({
    extends: "../../tsconfig.base.json",
    files: [],
    include: [],
    references: [{ path: "./tsconfig.app.json" }, { path: "./tsconfig.spec.json" }],
  }),
  "apps/shop/tsconfig.app.json": json({
    extends: "./tsconfig.json",
    compilerOptions: { outDir: "../../dist/out-tsc" },
    files: ["src/main.ts"],
    include: ["src/**/*.d.ts"],
  }),
  "apps/shop/tsconfig.spec.json": json({
    extends: "./tsconfig.json",
    compilerOptions: { outDir: "../../dist/out-tsc" },
    include: ["src/**/*.spec.ts", "src/**/*.d.ts"],
  }),
  "apps/shop/src/main.ts": 'import { AppComponent } from "./app/app.component";\nexport const boot = AppComponent;',
  "apps/shop/src/app/app.component.ts": 'import { Button } from "@shop/ui";\nimport { HeaderComponent } from "./header/header.component";\nexport const AppComponent = [Button, HeaderComponent];',
  "apps/shop/src/app/header/header.component.ts": 'import { cart } from "@shop/data/cart";\nexport const HeaderComponent = cart;',
  "apps/shop/src/app/app.component.spec.ts": 'import { AppComponent } from "./app.component";\nimport { Button } from "@shop/ui";\nexport const t = [AppComponent, Button];',
  "apps/shop/src/tools/unused.ts": 'import { Button } from "@shop/ui";\nexport const x = Button;',
  "libs/ui/tsconfig.json": json({ extends: "../../tsconfig.base.json", files: [], include: [], references: [{ path: "./tsconfig.lib.json" }] }),
  "libs/ui/tsconfig.lib.json": json({ extends: "./tsconfig.json", include: ["src/**/*.ts"], exclude: ["src/**/*.spec.ts"] }),
  "libs/ui/src/index.ts": 'export { Button } from "./lib/button";',
  "libs/ui/src/lib/button.ts": 'import { cart } from "@shop/data/cart";\nexport const Button = cart;',
  "libs/data/src/lib/cart.ts": "export const cart = 1;",
};

// Shared configs exported through package.json `exports` with a wildcard, a plain string and
// conditions, and two templates in one repo that each have a package with the same name.
export const WORKSPACE_EXPORTS = {
  "templates/a/package.json": json({ name: "template-a", private: true, workspaces: ["apps/*", "packages/*"] }),
  "templates/a/packages/config/package.json": json({ name: "@acme/tsconfig", exports: { "./*": "./configs/*.json" } }),
  "templates/a/packages/config/configs/next.json": json({ compilerOptions: { module: "esnext", moduleResolution: "bundler", paths: { "@/*": ["${configDir}/src/*"] } } }),
  "templates/a/apps/web/tsconfig.json": json({ extends: "@acme/tsconfig/next", include: ["src"] }),
  "templates/a/apps/web/src/page.ts": 'import { a } from "@/lib/a";',
  "templates/a/apps/web/src/lib/a.ts": "export const a = 1;",
  "templates/b/package.json": json({ name: "template-b", private: true, workspaces: ["apps/*", "packages/*"] }),
  "templates/b/packages/config/package.json": json({ name: "@acme/tsconfig", exports: "./base.json" }),
  "templates/b/packages/config/base.json": json({ compilerOptions: { module: "esnext", moduleResolution: "bundler", paths: { "~/*": ["${configDir}/app/*"] } } }),
  "templates/b/apps/site/tsconfig.json": json({ extends: "@acme/tsconfig" }),
  "templates/b/apps/site/app/main.ts": 'import { b } from "~/util/b";',
  "templates/b/apps/site/app/util/b.ts": "export const b = 1;",
  "templates/c/package.json": json({ name: "template-c", private: true, workspaces: ["packages/*"] }),
  "templates/c/packages/config/package.json": json({
    name: "@acme/tsconfig",
    exports: { "./react": { types: "./react.json", default: "./react.json" }, "./internal/*": null },
  }),
  "templates/c/packages/config/react.json": json({ compilerOptions: { module: "esnext", moduleResolution: "bundler", paths: { "#ui/*": ["${configDir}/ui/*"] } } }),
  "templates/c/packages/kit/tsconfig.json": json({ extends: "@acme/tsconfig/react" }),
  "templates/c/packages/kit/index.ts": 'import { c } from "#ui/c";',
  "templates/c/packages/kit/ui/c.ts": "export const c = 1;",
};

// checkJs on its own turns on allowJs, so .js files belong to the config and get its aliases.
export const CHECK_JS = {
  "tsconfig.json": json({ compilerOptions: { module: "esnext", moduleResolution: "bundler", checkJs: true, paths: { "@lib/*": ["./lib/*"] } }, include: ["src", "lib"] }),
  "src/app.js": 'import { helper } from "@lib/helper";',
  "lib/helper.js": "export const helper = 1;",
};

// "chart.js" is an npm package; with baseUrl "src" and a local src/chart/index.ts, TypeScript
// does not treat the import as that folder.
export const STRIPPED_NAME = {
  "tsconfig.json": json({ compilerOptions: { module: "esnext", moduleResolution: "bundler", baseUrl: "src" } }),
  "src/main.ts": 'import Chart from "chart.js";\nimport { util } from "util/format";',
  "src/chart/index.ts": "export default 1;",
  "src/util/format.ts": "export const util = 1;",
};

// Node subpath imports: "#name" aliases declared in package.json "imports", which TypeScript
// reads in the node16/nodenext/bundler modes. A second package uses classic node10 resolution,
// where TypeScript ignores them.
export const PACKAGE_IMPORTS = {
  "package.json": json({ name: "app", private: true, workspaces: ["packages/*"] }),
  "packages/server/package.json": json({
    name: "server",
    type: "module",
    imports: {
      "#utils/*": "./src/utils/*.js",
      "#db": { types: "./src/db/index.ts", default: "./dist/db/index.js" },
      "#config": "./src/config.ts",
      "#external": "lodash",
    },
  }),
  "packages/server/tsconfig.json": json({ compilerOptions: { module: "nodenext", strict: true }, include: ["src"] }),
  "packages/server/src/main.ts": 'import { format } from "#utils/format";\nimport { db } from "#db";\nimport { config } from "#config";\nimport _ from "#external";',
  "packages/server/src/utils/format.ts": "export const format = 1;",
  "packages/server/src/db/index.ts": "export const db = 1;",
  "packages/server/src/config.ts": "export const config = 1;",
  "packages/legacy/package.json": json({ name: "legacy", imports: { "#lib": "./lib/index.ts" } }),
  "packages/legacy/tsconfig.json": json({ compilerOptions: { module: "commonjs", moduleResolution: "node10" } }),
  "packages/legacy/main.ts": 'import { lib } from "#lib";',
  "packages/legacy/lib/index.ts": "export const lib = 1;",
};

// A matched "paths" pattern is final: when its target is missing TypeScript does not fall back
// to baseUrl, even though baseUrl alone would find the file.
export const PATHS_FINAL = {
  "tsconfig.json": json({ compilerOptions: { module: "esnext", moduleResolution: "bundler", baseUrl: ".", paths: { "lib/*": ["missing/*"] } } }),
  "src/main.ts": 'import a from "lib/a";\nimport b from "other/b";',
  "lib/a.ts": "export default 1;",
  "other/b.ts": "export default 2;",
};

// A pnpm/Turborepo-style monorepo where apps import other workspace packages by name. Exports
// come as a plain map, as conditions whose "types" entry points at unbuilt dist/ (TypeScript
// moves on to "default"), and as a "*" pattern; one package has no exports, only "main".
export const WORKSPACE_IMPORTS = {
  "package.json": json({ name: "turbo", private: true, workspaces: ["apps/*", "packages/*"] }),
  "packages/ui/package.json": json({ name: "@acme/ui", type: "module", exports: { ".": "./src/index.ts", "./button": "./src/button.tsx" } }),
  "packages/ui/src/index.ts": 'export { Button } from "./button";',
  "packages/ui/src/button.tsx": "export const Button = 1;",
  "packages/api/package.json": json({ name: "@acme/api", type: "module", exports: { ".": { types: "./dist/index.d.ts", default: "./src/index.ts" } } }),
  "packages/api/src/index.ts": "export const api = 1;",
  "packages/icons/package.json": json({ name: "@acme/icons", exports: { "./*": { types: "./src/*.ts" } } }),
  "packages/icons/src/star.ts": "export const star = 1;",
  "packages/legacy/package.json": json({ name: "legacy-utils", main: "lib/main.js" }),
  "packages/legacy/lib/main.ts": "export const legacy = 1;",
  "apps/web/package.json": json({ name: "web", type: "module" }),
  "apps/web/tsconfig.json": json({ compilerOptions: { module: "preserve", moduleResolution: "bundler", jsx: "preserve", noEmit: true }, include: ["src"] }),
  "apps/web/src/page.tsx":
    'import { Button } from "@acme/ui/button";\nimport { api } from "@acme/api";\nimport { star } from "@acme/icons/star";\nimport { legacy } from "legacy-utils";\nimport * as ui from "@acme/ui";\nimport React from "react";\nimport { secret } from "@acme/ui/src/button";',
};
