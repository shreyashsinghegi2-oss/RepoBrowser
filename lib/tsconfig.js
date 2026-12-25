// Finds and combines tsconfig.json / jsconfig.json files the way TypeScript does, so the
// import graph resolves path aliases with the settings TypeScript itself would use.
//
// Everything works on a repository snapshot: paths are repo-relative ("" is the root) and
// there is no node_modules, so `extends` can only follow files and workspace packages that
// are in the repo. Anything that can't be followed is reported as a warning, never guessed.

const MAX_EXTENDS_DEPTH = 10;
// No real tsconfig or package.json comes near this; anything bigger is not fetched or parsed.
const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_PATHS_PATTERNS = 1000;
const CONFIG_NAMES = ["tsconfig.json", "jsconfig.json"];
const TS_EXTS = /\.(d\.[cm]?ts|[cm]?tsx?)$/;
const JS_EXTS = /\.([cm]?jsx?)$/;
// Not TypeScript's own, but their tooling (vue-tsc, svelte-check, astro) uses the same configs.
const FRAMEWORK_EXTS = /\.(vue|svelte|astro)$/;
const CONFIG_DIR = "${configDir}";

function dirname(path) {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i);
}

function join(...parts) {
  const out = [];
  for (const seg of parts.filter(Boolean).join("/").split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === ".." && out.length && out.at(-1) !== "..") out.pop();
    else out.push(seg);
  }
  return out.join("/");
}

const isRelative = (spec) => spec === "." || spec === ".." || spec.startsWith("./") || spec.startsWith("../");

// tsconfig/jsconfig files are JSON with comments and trailing commas, and Windows editors
// often save them with a byte order mark. TypeScript accepts all three, so we do too.
// Both passes skip over strings, so a "//" or ",}" inside a value is left alone.
export function parseJsonc(text) {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let stripped = "";
  for (let i = 0, inString = false; i < source.length; i++) {
    const c = source[i];
    if (inString) {
      stripped += c;
      if (c === "\\") stripped += source[++i] ?? "";
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
      stripped += c;
    } else if (c === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") i++;
      stripped += "\n";
    } else if (c === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? source.length : end + 1;
      stripped += " ";
    } else {
      stripped += c;
    }
  }
  let out = "";
  for (let i = 0, inString = false; i < stripped.length; i++) {
    const c = stripped[i];
    if (inString) {
      out += c;
      if (c === "\\") out += stripped[++i] ?? "";
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
      out += c;
    } else if (c === ",") {
      let j = i + 1;
      while (/\s/.test(stripped[j] ?? "")) j++;
      if (stripped[j] !== "}" && stripped[j] !== "]") out += c;
    } else {
      out += c;
    }
  }
  try {
    const json = JSON.parse(out);
    return json && typeof json === "object" && !Array.isArray(json) ? json : null;
  } catch {
    return null;
  }
}

// --- extends / references targets -------------------------------------------------------

// "@scope/name/sub/path" -> ["@scope/name", "sub/path"]
export function splitPackageSpec(spec) {
  const parts = spec.split("/");
  const n = spec.startsWith("@") ? 2 : 1;
  return [parts.slice(0, n).join("/"), parts.slice(n).join("/")];
}

// Conditions TypeScript uses when it resolves a package for `extends`.
const EXPORT_CONDITIONS = new Set(["types", "require", "node", "default"]);

// A target from package.json `exports`: a string, a list of fallbacks, or an object of
// conditions where the first matching key wins (key order matters, as in Node).
function exportTarget(target, star) {
  if (typeof target === "string") return star === undefined ? target : target.replaceAll("*", star);
  if (Array.isArray(target)) {
    for (const t of target) {
      const hit = exportTarget(t, star);
      if (hit) return hit;
    }
    return null;
  }
  if (target && typeof target === "object") {
    for (const [key, value] of Object.entries(target)) {
      if (!EXPORT_CONDITIONS.has(key)) continue;
      const hit = exportTarget(value, star);
      if (hit) return hit;
    }
  }
  return null;
}

// Node's rules for `exports`: a plain string or condition object exports only the package
// root; otherwise keys are subpaths, an exact key wins, then the `*` pattern with the longest
// prefix. Returns undefined when the package has no `exports` (so the plain path is used),
// and null when `exports` exists but does not export this subpath.
function packageExport(exportsField, subpath) {
  if (exportsField === undefined || exportsField === null) return undefined;
  const key = subpath ? `./${subpath}` : ".";
  const isSubpathMap =
    exportsField && typeof exportsField === "object" && !Array.isArray(exportsField) && Object.keys(exportsField).some((k) => k.startsWith("."));
  if (!isSubpathMap) return key === "." ? exportTarget(exportsField) : null;
  if (key in exportsField) return exportTarget(exportsField[key]);
  let best = null;
  for (const pattern of Object.keys(exportsField)) {
    const star = pattern.indexOf("*");
    if (star === -1 || pattern.indexOf("*", star + 1) !== -1) continue;
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (!key.startsWith(prefix) || !key.endsWith(suffix) || key.length < prefix.length + suffix.length) continue;
    if (!best || prefix.length > best.prefix.length) best = { pattern, prefix, suffix };
  }
  if (!best) return null;
  return exportTarget(exportsField[best.pattern], key.slice(best.prefix.length, key.length - best.suffix.length));
}

// When two packages in one repo share a name (templates, examples, fixtures), Node would find
// the one installed in the nearest node_modules, which belongs to the workspace the config is
// in. Approximate that with the package whose folder shares the longest path with the config.
function pickPackage(candidates, fromDir) {
  if (!candidates?.length) return null;
  const shared = (dir) => {
    const a = dir ? dir.split("/") : [];
    const b = fromDir ? fromDir.split("/") : [];
    let n = 0;
    while (n < a.length && n < b.length && a[n] === b[n]) n++;
    return n;
  };
  return [...candidates].sort((x, y) => shared(y.dir) - shared(x.dir) || x.dir.split("/").length - y.dir.split("/").length)[0];
}

// Accepts packages as Map name -> info or Map name -> [info, ...].
function packageList(packages, name) {
  const value = packages?.get(name);
  return value ? [value].flat() : [];
}

// Where an `extends` value points, as candidate repo paths in the order TypeScript tries them.
// Returns null for a package that isn't a workspace package in this repo.
function extendsCandidates(spec, fromDir, packages) {
  if (isRelative(spec)) {
    const path = join(fromDir, spec);
    return spec.endsWith(".json") ? [path] : [path, `${path}.json`];
  }
  if (spec.startsWith("/")) return null;
  const [name, sub] = splitPackageSpec(spec);
  const pkg = pickPackage(packageList(packages, name), fromDir);
  if (!pkg) return null;
  const exported = packageExport(pkg.exports, sub);
  // With `exports`, only what it exports can be reached.
  if (exported !== undefined) return exported ? [join(pkg.dir, exported)] : [];
  const candidates = [];
  if (sub) {
    candidates.push(join(pkg.dir, sub));
    if (!sub.endsWith(".json")) candidates.push(join(pkg.dir, `${sub}.json`));
  } else {
    if (typeof pkg.tsconfig === "string") candidates.push(join(pkg.dir, pkg.tsconfig));
    candidates.push(join(pkg.dir, "tsconfig.json"));
  }
  return candidates;
}

// A project reference may name a directory (meaning its tsconfig.json) or a config file.
function referenceCandidates(refPath, fromDir) {
  const path = join(fromDir, refPath);
  return path.endsWith(".json") ? [path] : [join(path, "tsconfig.json"), path];
}

function packageInfo(path, text) {
  const json = parseJsonc(text);
  if (!json || typeof json.name !== "string") return null;
  return {
    name: json.name,
    dir: dirname(path),
    tsconfig: json.tsconfig,
    exports: json.exports,
    entries: ["types", "typings", "main", "module"].map((k) => json[k]).filter((v) => typeof v === "string"),
  };
}

// --- loading from a repo --------------------------------------------------------------

// Works out which config files the import graph needs and downloads them: the tsconfig.json
// or jsconfig.json in every folder above an analysed file, then whatever those extend or
// reference, following chains until nothing new turns up. Workspace package.json files are
// read only when some config extends a package by name.
//
// fetchTexts(paths) must resolve to a Map of path -> text; missing paths are reported.
// sizes (optional): Map of path -> bytes from the tree, so oversized configs are never fetched.
export async function loadConfigs(treePaths, codePaths, fetchTexts, { maxConfigs = 200, maxPackages = 400, sizes } = {}) {
  const tree = new Set(treePaths);
  const texts = new Map();
  const warnings = [];
  const requested = new Set();
  let packages = null;
  // The package.json that scopes each analysed file, for package.json "imports" (#aliases).
  const scopes = new Map();

  let queue = new Set();
  const scopePaths = new Set();
  const seenDirs = new Set();
  for (const file of codePaths) {
    for (let d = dirname(file); !seenDirs.has(d); d = dirname(d)) {
      seenDirs.add(d);
      for (const name of CONFIG_NAMES) if (tree.has(join(d, name))) queue.add(join(d, name));
      if (tree.has(join(d, "package.json"))) scopePaths.add(join(d, "package.json"));
      if (d === "") break;
    }
  }
  const tooBig = (path) => {
    if (!(sizes?.get(path) > MAX_CONFIG_BYTES)) return false;
    warnings.push(`${path} is larger than ${MAX_CONFIG_BYTES / 1024} KB, so it was not read`);
    return true;
  };
  const scopeList = [...scopePaths].filter((p) => !tooBig(p)).slice(0, maxPackages);
  if (scopeList.length) for (const [path, text] of await fetchTexts(scopeList)) scopes.set(path, text);

  for (let round = 0; queue.size && round <= MAX_EXTENDS_DEPTH; round++) {
    let batch = [...queue].filter((p) => !requested.has(p));
    if (requested.size + batch.length > maxConfigs) {
      // Shallowest first, so the root and shared base configs are the ones kept.
      batch.sort((a, b) => a.split("/").length - b.split("/").length);
      const keep = Math.max(0, maxConfigs - requested.size);
      warnings.push(`Only ${maxConfigs} tsconfig/jsconfig files were read; ${batch.length - keep} more were skipped`);
      batch = batch.slice(0, keep);
    }
    batch.forEach((p) => requested.add(p));
    batch = batch.filter((p) => !tooBig(p));
    if (!batch.length) break;
    const got = await fetchTexts(batch);
    const next = new Set();
    const byName = [];
    for (const path of batch) {
      if (!got.has(path)) {
        warnings.push(`${path} could not be downloaded, so its settings were skipped`);
        continue;
      }
      texts.set(path, got.get(path));
      const json = parseJsonc(got.get(path));
      if (!json) continue;
      const dir = dirname(path);
      for (const spec of [json.extends].flat()) {
        if (typeof spec !== "string") continue;
        if (isRelative(spec)) extendsCandidates(spec, dir).filter((p) => tree.has(p)).slice(0, 1).forEach((p) => next.add(p));
        else byName.push({ spec, dir });
      }
      for (const ref of Array.isArray(json.references) ? json.references : []) {
        if (typeof ref?.path !== "string") continue;
        const hit = referenceCandidates(ref.path, dir).find((p) => tree.has(p));
        if (hit) next.add(hit);
      }
    }
    if (byName.length && !packages) {
      const allManifests = treePaths.filter((p) => p === "package.json" || p.endsWith("/package.json"));
      // Shallowest first: workspace packages sit near the top, test fixtures deep down.
      const manifests = allManifests
        .filter((p) => !(sizes?.get(p) > MAX_CONFIG_BYTES))
        .sort((a, b) => a.split("/").length - b.split("/").length)
        .slice(0, maxPackages);
      if (allManifests.length > maxPackages) {
        warnings.push(`Only ${maxPackages} of ${allManifests.length} package.json files were read to follow "extends" by package name`);
      }
      const missing = manifests.filter((p) => !scopes.has(p));
      const got = new Map([...scopes].filter(([p]) => manifests.includes(p)));
      if (missing.length) for (const [p, text] of await fetchTexts(missing)) got.set(p, text);
      packages = new Map();
      for (const [path, text] of got) {
        const info = packageInfo(path, text);
        if (info) packages.set(info.name, [...(packages.get(info.name) ?? []), info]);
      }
    }
    for (const { spec, dir } of byName) {
      const hit = extendsCandidates(spec, dir, packages)?.find((p) => tree.has(p));
      if (hit) next.add(hit);
    }
    queue = next;
  }
  return { texts, packages: packages ?? new Map(), scopes, warnings };
}

// --- matching files against include / exclude ----------------------------------------

// Patterns come from any public repo, so matching must stay cheap however they are written.
// A pattern is split into folder segments and matched against the path's segments by
// walking both once, keeping the set of pattern positions still possible (no backtracking):
// the work is at most (pattern segments x path segments) per file. Absurdly long patterns
// are ignored with a warning.
const MAX_PATTERN_LENGTH = 1024;
const MAX_PATTERN_SEGMENTS = 64;
const MAX_PATTERNS = 64;
const IMPLICIT_EXCLUDES = new Set(["node_modules", "bower_components", "jspm_packages"]);

// `*` and `?` within one name, without backtracking blowups (classic two-pointer match).
function matchName(pattern, name) {
  let p = 0;
  let n = 0;
  let starP = -1;
  let starN = 0;
  while (n < name.length) {
    if (p < pattern.length && (pattern[p] === "?" || pattern[p] === name[n])) {
      p++;
      n++;
    } else if (p < pattern.length && pattern[p] === "*") {
      starP = p++;
      starN = n;
    } else if (starP !== -1) {
      p = starP + 1;
      n = ++starN;
    } else {
      return false;
    }
  }
  while (pattern[p] === "*") p++;
  return p === pattern.length;
}

// TypeScript's wildcard rules: `*` and `?` stay within one folder, `**` spans any number of
// folders, and in include patterns wildcards skip names starting with a dot and the
// node_modules / bower_components / jspm_packages folders. An exclude pattern also excludes
// everything under a folder it matches.
function compileGlob(pattern, usage) {
  if (pattern.length > MAX_PATTERN_LENGTH) return null;
  const segs = pattern.split("/").filter(Boolean);
  const last = segs.at(-1);
  if (usage === "include") {
    // A last segment with no wildcard and no extension names a folder: everything under it.
    if (!last || (!/[*?]/.test(last) && !last.includes("."))) segs.push("**", "*");
    else if (last === "**") segs.push("*");
  } else if (last === "**") {
    segs.pop();
  }
  // Repeated `**` match the same thing as one.
  const compact = segs.filter((seg, i) => !(seg === "**" && segs[i - 1] === "**"));
  if (compact.length > MAX_PATTERN_SEGMENTS) return null;
  const include = usage === "include";

  const segMatches = (seg, name) => {
    if (!/[*?]/.test(seg)) return seg === name;
    if (include && name.startsWith(".") && /^[*?]/.test(seg)) return false;
    // In include patterns TypeScript's `*` never covers the dot of a trailing ".min.js", so
    // "*.js" skips minified files while "*.min.js" still matches them.
    if (include && name.endsWith(".min.js") && seg.includes("*")) {
      const dot = name.length - ".min.js".length;
      for (let k = 0; k < seg.length; k++) {
        if ((seg[k] === "." || seg[k] === "?") && matchName(seg.slice(0, k), name.slice(0, dot)) && matchName(seg.slice(k + 1), "min.js")) {
          return true;
        }
      }
      return false;
    }
    return matchName(seg, name);
  };
  // Pattern positions reachable without consuming a name (skipping over `**`).
  const close = (states) => {
    for (const i of states) if (compact[i] === "**") states.add(i + 1);
    return states;
  };

  return (path) => {
    const names = path.split("/");
    let states = close(new Set([0]));
    for (let k = 0; k < names.length; k++) {
      const name = names[k];
      const isFolder = k < names.length - 1;
      const next = new Set();
      for (const i of states) {
        const seg = compact[i];
        if (seg === undefined) continue;
        if (seg === "**") {
          const allowed = !include || (isFolder && !name.startsWith(".") && !IMPLICIT_EXCLUDES.has(name));
          if (allowed) next.add(i);
        } else if (segMatches(seg, name)) {
          next.add(i + 1);
        }
      }
      states = close(next);
      if (!states.size) return false;
      // An exclude that matches a folder excludes everything under it.
      if (!include && states.has(compact.length)) return true;
    }
    return states.has(compact.length);
  };
}

// --- combining configs ------------------------------------------------------------------

// texts: Map of config path -> text (from loadConfigs, or given directly in tests).
// packages: Map of workspace package name -> [{ dir, tsconfig, exports }, ...].
// Returns configFor(file) -> { path, baseUrl, pathsBase, patterns } | null, plus warnings.
//
// program (optional): { files, importsOf(file) -> specs, resolve(from, spec, config) -> path }
// lets the lookup see which files a config reaches through imports, as TypeScript does.
export function createConfigLookup(texts = new Map(), packages = new Map(), program = null, scopes = new Map()) {
  const warnings = new Set();
  // The nearest package.json above a file decides its "imports", as in Node; null if none.
  const scopeCache = new Map();
  const scopeFor = (file) => {
    for (let d = dirname(file); ; d = dirname(d)) {
      if (scopeCache.has(d)) return scopeCache.get(d);
      const path = join(d, "package.json");
      if (scopes.has(path)) {
        const json = parseJsonc(scopes.get(path));
        const scope = json?.imports && typeof json.imports === "object" ? { dir: d, imports: json.imports } : null;
        scopeCache.set(d, scope);
        return scope;
      }
      if (d === "") return null;
    }
  };
  const memberSets = new Map();
  const compileAll = (path, allSpecs, usage) => {
    // Real configs list a handful of patterns; cap them so one file can't multiply the work.
    const specs = allSpecs.slice(0, MAX_PATTERNS);
    if (allSpecs.length > MAX_PATTERNS) {
      warnings.add(`${path} lists ${allSpecs.length} ${usage} patterns; only the first ${MAX_PATTERNS} were used`);
    }
    return specs.flatMap((spec) => {
      const match = compileGlob(spec, usage);
      if (!match) warnings.add(`${path} has an ${usage} pattern that is too long to match safely, so it was ignored`);
      return match ? [match] : [];
    });
  };
  const parsed = new Map();
  const raw = new Map();
  const effective = new Map();
  const byFile = new Map();

  const json = (path) => {
    if (!parsed.has(path)) {
      const value = texts.has(path) ? parseJsonc(texts.get(path)) : null;
      if (texts.has(path) && !value) warnings.add(`${path} is not valid JSON, so its settings were skipped`);
      parsed.set(path, value);
    }
    return parsed.get(path);
  };

  // A config with its `extends` chain merged in, before anything is made relative to the
  // config that is finally used. Each setting remembers the folder of the config that set it.
  const merged = (path, stack = []) => {
    if (raw.has(path)) return raw.get(path);
    const config = json(path);
    if (!config) return null;
    if (stack.includes(path) || stack.length > MAX_EXTENDS_DEPTH) {
      warnings.add(`${stack.at(-1)} extends ${path} in a loop, so that "extends" was skipped`);
      return null;
    }
    const dir = dirname(path);
    const result = { options: {}, files: undefined, include: undefined, exclude: undefined };
    // Later entries of an `extends` array win over earlier ones; the config itself wins over all.
    for (const spec of [config.extends].flat()) {
      if (typeof spec !== "string") continue;
      const candidates = extendsCandidates(spec, dir, packages);
      const target = candidates?.find((p) => texts.has(p));
      if (!target) {
        warnings.add(
          isRelative(spec)
            ? `${path} extends "${spec}", which is not in this repo, so its settings were skipped`
            : candidates
              ? `${path} extends "${spec}", but that workspace package doesn't provide it, so its settings were skipped`
              : `Settings from "${spec}" (extended by ${path}) come from an npm package that is not in this repo, so they were skipped`,
        );
        continue;
      }
      const base = merged(target, [...stack, path]);
      if (!base) continue;
      Object.assign(result.options, base.options);
      for (const key of ["files", "include", "exclude"]) if (base[key]) result[key] = base[key];
    }
    const options = config.compilerOptions && typeof config.compilerOptions === "object" ? config.compilerOptions : {};
    for (const [key, value] of Object.entries(options)) {
      if (value === null) delete result.options[key];
      else result.options[key] = { value, dir };
    }
    for (const key of ["files", "include", "exclude"]) {
      if (Array.isArray(config[key])) result[key] = { value: config[key].filter((s) => typeof s === "string"), dir };
    }
    raw.set(path, result);
    return result;
  };

  // The settings of `path` as the config TypeScript actually uses for a file.
  const finalize = (path) => {
    if (effective.has(path)) return effective.get(path);
    const base = merged(path);
    if (!base) {
      effective.set(path, null);
      return null;
    }
    const leafDir = dirname(path);
    // ${configDir} always means the folder of the config in use, even inside a shared base.
    const expand = (value, dir) =>
      value.startsWith(CONFIG_DIR) ? join(leafDir, value.slice(CONFIG_DIR.length)) : join(dir, value);
    const opt = (key) => base.options[key];

    const baseUrl = typeof opt("baseUrl")?.value === "string" ? expand(opt("baseUrl").value, opt("baseUrl").dir) : undefined;
    const pathsOpt = opt("paths")?.value && typeof opt("paths").value === "object" ? opt("paths") : null;
    // Like TypeScript: paths are relative to baseUrl when there is one, else to the config that set them.
    const pathsBase = baseUrl ?? (pathsOpt ? pathsOpt.dir : leafDir);
    const pathEntries = Object.entries(pathsOpt?.value ?? {});
    if (pathEntries.length > MAX_PATHS_PATTERNS) {
      warnings.add(`${path} has ${pathEntries.length} "paths" entries; only the first ${MAX_PATHS_PATTERNS} were used`);
    }
    const patterns = pathEntries
      .slice(0, MAX_PATHS_PATTERNS)
      .filter(([key, targets]) => Array.isArray(targets) && key.split("*").length <= 2)
      .map(([key, targets]) => {
        const [prefix, suffix = null] = key.split("*");
        return {
          prefix,
          suffix,
          targets: targets
            .filter((t) => typeof t === "string")
            .map((t) => (t.startsWith(CONFIG_DIR) ? join(leafDir, t.slice(CONFIG_DIR.length)) : join(pathsBase, t))),
        };
      });

    const isJsconfig = path.split("/").pop() === "jsconfig.json";
    // As in TypeScript, checkJs turns on allowJs unless allowJs is set; jsconfig.json defaults it on.
    const allowJs = opt("allowJs") ? opt("allowJs").value === true : opt("checkJs")?.value === true || isJsconfig;
    const files = base.files ? new Set(base.files.value.map((f) => expand(f, base.files.dir))) : null;
    // TypeScript rejects (and ignores) an include ending in "**", and any spec with ".."
    // after a "**"; we do the same, with a warning.
    const valid = (spec, usage) => {
      const ok = !/(^|\/)\*\*\/(.*\/)?\.\.($|\/)/.test(spec) && !(usage === "include" && /(^|\/)\*\*\/?$/.test(spec));
      if (!ok) warnings.add(`${path} has an ${usage} pattern "${spec}" that TypeScript rejects, so it was ignored`);
      return ok;
    };
    const includeSpecs = base.include
      ? base.include.value.filter((s) => valid(s, "include")).map((s) => expand(s, base.include.dir))
      : files
        ? []
        : [leafDir ? `${leafDir}/**/*` : "**/*"];
    const excludeSpecs = base.exclude
      ? base.exclude.value.filter((s) => valid(s, "exclude")).map((s) => expand(s, base.exclude.dir))
      : // With no `exclude`, TypeScript excludes only outDir and declarationDir; node_modules and
        // friends are skipped by the `**` wildcard itself, so naming them in `include` still works.
        ["outDir", "declarationDir"].filter((key) => typeof opt(key)?.value === "string").map((key) => expand(opt(key).value, opt(key).dir));
    const result = {
      path,
      dir: leafDir,
      baseUrl,
      pathsBase,
      patterns,
      allowJs,
      files,
      include: compileAll(path, includeSpecs, "include"),
      exclude: compileAll(path, excludeSpecs, "exclude"),
      references: Array.isArray(json(path).references) ? json(path).references : [],
      packageImports: usesPackageImports(opt),
    };
    effective.set(path, result);
    return result;
  };

  const supported = (config, file) => TS_EXTS.test(file) || FRAMEWORK_EXTS.test(file) || (config.allowJs && JS_EXTS.test(file));

  // Whether the config lists the file itself, through `files` or `include` minus `exclude`.
  const ownsAsRoot = (config, file) => {
    if (config.files?.has(file)) return true;
    if (!supported(config, file)) return false;
    return config.include.some((match) => match(file)) && !config.exclude.some((match) => match(file));
  };

  // Files a config's program contains because a file it includes imports them (directly or
  // through other imports), as TypeScript adds them. An Angular or Nx tsconfig.app.json lists
  // only src/main.ts and still owns the whole app this way. Needs `program` from the caller.
  const members = (config) => {
    if (memberSets.has(config.path)) return memberSets.get(config.path);
    const found = new Set();
    memberSets.set(config.path, found);
    if (!program) return found;
    const queue = program.files.filter((f) => ownsAsRoot(config, f));
    queue.forEach((f) => found.add(f));
    while (queue.length) {
      const from = queue.pop();
      for (const spec of program.importsOf(from)) {
        const hit = program.resolve(from, spec, config);
        if (hit && !found.has(hit) && supported(config, hit)) {
          found.add(hit);
          queue.push(hit);
        }
      }
    }
    return found;
  };

  const owns = (config, file) => ownsAsRoot(config, file) || members(config).has(file);

  // The config itself if it includes the file, else one of its project references (and theirs).
  const ownerFrom = (path, file, seen) => {
    if (seen.has(path)) return null;
    seen.add(path);
    const config = finalize(path);
    if (!config) return null;
    if (owns(config, file)) return config;
    for (const ref of config.references) {
      if (typeof ref?.path !== "string") continue;
      const target = referenceCandidates(ref.path, config.dir).find((p) => texts.has(p));
      if (!target) {
        warnings.add(`${path} references "${ref.path}", which is not in this repo`);
        continue;
      }
      const hit = ownerFrom(target, file, seen);
      if (hit) return hit;
    }
    return null;
  };

  // How TypeScript's language service picks a file's project: the nearest tsconfig.json
  // (or jsconfig.json when a folder has no tsconfig.json), then its references, and since
  // TypeScript 5.6 the next config further up when neither includes the file.
  const configFor = (file) => {
    if (byFile.has(file)) return byFile.get(file);
    let found = null;
    const seen = new Set();
    for (let d = dirname(file); ; d = dirname(d)) {
      const path = CONFIG_NAMES.map((name) => join(d, name)).find((p) => texts.has(p));
      if (path) found = ownerFrom(path, file, seen);
      if (found || d === "") break;
    }
    byFile.set(file, found);
    return found;
  };

  // Workspace packages by name, from the package.json files read for `extends` and the ones
  // above analysed files, so `import x from "@acme/ui"` can reach the package's source.
  let workspace = null;
  const workspacePackage = (name, fromFile) => {
    if (!workspace) {
      workspace = new Map();
      const add = (info) => {
        const list = workspace.get(info.name) ?? [];
        if (!list.some((p) => p.dir === info.dir)) workspace.set(info.name, [...list, info]);
      };
      for (const list of packages?.values() ?? []) [list].flat().forEach(add);
      for (const [path, text] of scopes) {
        const info = packageInfo(path, text);
        if (info) add(info);
      }
    }
    return pickPackage(workspace.get(name), dirname(fromFile));
  };

  return { configFor, scopeFor, workspacePackage, warnings };
}

// Candidate paths for an import, in TypeScript order: an exact key first, then the
// wildcard key with the longest prefix. Targets are already repo-relative.
export function matchPaths(patterns, spec) {
  const exact = patterns.find((p) => p.suffix === null && p.prefix === spec);
  if (exact) return exact.targets;
  let best = null;
  for (const p of patterns) {
    if (p.suffix === null || !spec.startsWith(p.prefix) || !spec.endsWith(p.suffix)) continue;
    if (spec.length < p.prefix.length + p.suffix.length) continue;
    if (!best || p.prefix.length > best.prefix.length) best = p;
  }
  if (!best) return [];
  const star = spec.slice(best.prefix.length, spec.length - best.suffix.length);
  return best.targets.map((t) => t.replace("*", star));
}

// Whether TypeScript reads package.json "imports" for a config: on by default for the node16,
// nodenext and bundler resolution modes (including the modes implied by `module`), and when
// resolvePackageJsonImports says so.
function usesPackageImports(opt) {
  if (typeof opt("resolvePackageJsonImports")?.value === "boolean") return opt("resolvePackageJsonImports").value;
  const lower = (key) => (typeof opt(key)?.value === "string" ? opt(key).value.toLowerCase() : undefined);
  const moduleKind = lower("module");
  const resolution =
    lower("moduleResolution") ??
    (["node16", "node18", "node20", "nodenext"].includes(moduleKind) ? "node16" : moduleKind === "preserve" ? "bundler" : "node10");
  return ["node16", "nodenext", "bundler"].includes(resolution);
}

// Resolves a "#name" import through package.json "imports" (Node's subpath imports): an exact
// key first, then the "*" pattern with the longest prefix. Returns a repo path to try, or null
// (including targets that point into another package).
export function matchPackageImport(scope, spec) {
  if (!scope || !spec.startsWith("#")) return null;
  const map = scope.imports;
  let target;
  if (spec in map) target = importTarget(map[spec]);
  else {
    let best = null;
    for (const key of Object.keys(map)) {
      const star = key.indexOf("*");
      if (star === -1 || key.indexOf("*", star + 1) !== -1) continue;
      const prefix = key.slice(0, star);
      const suffix = key.slice(star + 1);
      if (!spec.startsWith(prefix) || !spec.endsWith(suffix) || spec.length < prefix.length + suffix.length) continue;
      if (!best || prefix.length > best.prefix.length) best = { key, prefix, suffix };
    }
    if (best) target = importTarget(map[best.key], spec.slice(best.prefix.length, spec.length - best.suffix.length));
  }
  return typeof target === "string" && target.startsWith("./") ? join(scope.dir, target) : null;
}

const IMPORT_CONDITIONS = new Set(["types", "import", "require", "node", "default"]);
function importTarget(target, star) {
  if (typeof target === "string") return star === undefined ? target : target.replaceAll("*", star);
  if (Array.isArray(target)) {
    for (const t of target) {
      const hit = importTarget(t, star);
      if (hit) return hit;
    }
    return null;
  }
  if (target && typeof target === "object") {
    for (const [key, value] of Object.entries(target)) {
      if (!IMPORT_CONDITIONS.has(key)) continue;
      const hit = importTarget(value, star);
      if (hit) return hit;
    }
  }
  return null;
}

// Every target `exports` offers for a subpath, in the order TypeScript tries them: an exact
// key or the best "*" pattern, then each matching condition in key order (TypeScript moves on
// when a condition's file doesn't exist, such as a "types" entry pointing at unbuilt dist/).
// Returns undefined when the package has no `exports`.
export function exportCandidates(exportsField, subpath) {
  if (exportsField === undefined || exportsField === null) return undefined;
  const key = subpath ? `./${subpath}` : ".";
  const isSubpathMap =
    typeof exportsField === "object" && !Array.isArray(exportsField) && Object.keys(exportsField).some((k) => k.startsWith("."));
  let target;
  let star;
  if (!isSubpathMap) {
    if (key !== ".") return [];
    target = exportsField;
  } else if (key in exportsField) {
    target = exportsField[key];
  } else {
    let best = null;
    for (const pattern of Object.keys(exportsField)) {
      const i = pattern.indexOf("*");
      if (i === -1 || pattern.indexOf("*", i + 1) !== -1) continue;
      const prefix = pattern.slice(0, i);
      const suffix = pattern.slice(i + 1);
      if (!key.startsWith(prefix) || !key.endsWith(suffix) || key.length < prefix.length + suffix.length) continue;
      if (!best || prefix.length > best.prefix.length) best = { pattern, prefix, suffix };
    }
    if (!best) return [];
    target = exportsField[best.pattern];
    star = key.slice(best.prefix.length, key.length - best.suffix.length);
  }
  const out = [];
  const walk = (t) => {
    if (typeof t === "string") out.push(star === undefined ? t : t.replaceAll("*", star));
    else if (Array.isArray(t)) t.forEach(walk);
    else if (t && typeof t === "object") {
      for (const [condition, value] of Object.entries(t)) if (IMPORT_CONDITIONS.has(condition)) walk(value);
    }
  };
  walk(target);
  return out.filter((t) => t.startsWith("./"));
}
