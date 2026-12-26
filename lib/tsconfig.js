// Finds and combines tsconfig.json / jsconfig.json files the way TypeScript does, so the
// import graph resolves path aliases with the settings TypeScript itself would use.
//
// Everything works on a repository snapshot: paths are repo-relative ("" is the root) and
// there is no node_modules, so `extends` can only follow files and workspace packages that
// are in the repo. Anything that can't be followed is reported as a warning, never guessed.

// Not a work limit (the budget is that): it only keeps the recursive `extends` merge from
// overflowing the stack on an absurdly long chain. No real repo comes close to 64 levels.
const MAX_EXTENDS_DEPTH = 64;
// Longest pattern, `paths` key or target, `exports` target, import specifier or path built
// from them. Real ones are far shorter; this bounds every single string we build.
export const MAX_PATH_LENGTH = 1024;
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
// Strings are skipped over, so a "//" or ",}" inside a value is left alone.
export function parseJsonc(text) {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const asObject = (json) => (json && typeof json === "object" && !Array.isArray(json) ? json : null);
  // Most configs are plain JSON.
  try {
    return asObject(JSON.parse(source));
  } catch {
    // Comments or trailing commas: strip them below.
  }
  const n = source.length;
  // Skips whitespace and comments from i; returns the index of the next other character.
  const skip = (i) => {
    for (;;) {
      while (i < n && /\s/.test(source[i])) i++;
      if (source[i] === "/" && source[i + 1] === "/") {
        const end = source.indexOf("\n", i);
        i = end === -1 ? n : end;
      } else if (source[i] === "/" && source[i + 1] === "*") {
        const end = source.indexOf("*/", i + 2);
        i = end === -1 ? n : end + 2;
      } else return i;
    }
  };
  // One pass that copies plain runs as slices (a long config never builds a string one
  // character at a time), drops comments, and drops a comma that only closes a list.
  const parts = [];
  let start = 0;
  for (let i = 0; i < n; ) {
    const c = source[i];
    if (c === '"') {
      i++;
      while (i < n && source[i] !== '"') i += source[i] === "\\" ? 2 : 1;
      i++;
    } else if (c === "/" && (source[i + 1] === "/" || source[i + 1] === "*")) {
      parts.push(source.slice(start, i), " ");
      i = start = skip(i);
    } else if (c === ",") {
      const next = skip(i + 1);
      if (source[next] === "}" || source[next] === "]") {
        parts.push(source.slice(start, i));
        start = i + 1;
      }
      i++;
    } else i++;
  }
  parts.push(source.slice(start));
  try {
    return asObject(JSON.parse(parts.join("")));
  } catch {
    return null;
  }
}

// --- extends / references targets -------------------------------------------------------

// "@scope/name/sub/path" -> ["@scope/name", "sub/path"]
function splitPackageSpec(spec) {
  const parts = spec.split("/");
  const n = spec.startsWith("@") ? 2 : 1;
  return [parts.slice(0, n).join("/"), parts.slice(n).join("/")];
}

// Conditions TypeScript uses when it resolves a package for `extends`.
const EXPORT_CONDITIONS = new Set(["types", "require", "node", "default"]);

// A target from package.json `exports`: a string, a list of fallbacks, or an object of
// conditions where the first matching key wins (key order matters, as in Node).
// Real packages nest conditions two or three levels deep; anything past this is ignored, so a
// hostile package.json can't overflow the stack. Each step is paid for from the graph budget.
const MAX_CONDITION_DEPTH = 32;
function exportTarget(target, star, budget, depth = 0) {
  if (depth > MAX_CONDITION_DEPTH || !budget.spend(8)) return null;
  if (typeof target === "string") return expandStar(target, star, true);
  if (Array.isArray(target)) {
    for (const t of target) {
      const hit = exportTarget(t, star, budget, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  if (target && typeof target === "object") {
    for (const [key, value] of Object.entries(target)) {
      if (!EXPORT_CONDITIONS.has(key)) continue;
      const hit = exportTarget(value, star, budget, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

// Whether an `exports` object is a map of subpaths, and its "*" keys longest prefix first (ties
// keep key order, as Node does), worked out once per package instead of once per `extends`.
const exportInfoCache = new WeakMap();
function exportInfo(exportsField) {
  if (!exportsField || typeof exportsField !== "object" || Array.isArray(exportsField)) return { subpaths: false, patterns: [] };
  if (!exportInfoCache.has(exportsField)) {
    const keys = Object.keys(exportsField);
    const patterns = [];
    for (const pattern of keys) {
      const star = pattern.indexOf("*");
      if (star === -1 || pattern.indexOf("*", star + 1) !== -1) continue;
      patterns.push({ pattern, prefix: pattern.slice(0, star), suffix: pattern.slice(star + 1) });
    }
    patterns.sort((x, y) => y.prefix.length - x.prefix.length);
    exportInfoCache.set(exportsField, { subpaths: keys.some((k) => k.startsWith(".")), patterns });
  }
  return exportInfoCache.get(exportsField);
}

// Node's rules for `exports`: a plain string or condition object exports only the package
// root; otherwise keys are subpaths, an exact key wins, then the `*` pattern with the longest
// prefix. Returns undefined when the package has no `exports` (so the plain path is used),
// and null when `exports` exists but does not export this subpath.
function packageExport(exportsField, subpath, budget) {
  if (exportsField === undefined || exportsField === null) return undefined;
  const key = subpath ? `./${subpath}` : ".";
  const { subpaths, patterns } = exportInfo(exportsField);
  if (!subpaths) return key === "." ? exportTarget(exportsField, undefined, budget) : null;
  if (Object.hasOwn(exportsField, key)) return exportTarget(exportsField[key], undefined, budget);
  if (!budget.spend(patterns.length + key.length)) return null;
  const best = patterns.find(({ prefix, suffix }) => key.length >= prefix.length + suffix.length && key.startsWith(prefix) && key.endsWith(suffix));
  if (!best) return null;
  return exportTarget(exportsField[best.pattern], key.slice(best.prefix.length, key.length - best.suffix.length), budget);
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
function extendsCandidates(spec, fromDir, packages, budget) {
  if (isRelative(spec)) {
    const path = join(fromDir, spec);
    return spec.endsWith(".json") ? [path] : [path, `${path}.json`];
  }
  if (spec.startsWith("/")) return null;
  const [name, sub] = splitPackageSpec(spec);
  const pkg = pickPackage(packageList(packages, name), fromDir);
  if (!pkg) return null;
  const exported = packageExport(pkg.exports, sub, budget);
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
  };
}

// --- one work budget for the whole graph ----------------------------------------------

// Everything that a repo's configs can make us do spends from one budget per graph: bytes
// downloaded and parsed, `extends` and `references` steps, package.json reads, pattern
// compiles, include/exclude matching steps, `paths` lookups and target expansions. A unit is
// roughly one cheap step, so the budget bounds the total work, however the configs are written.
// When it runs out, nothing more is read or matched, files fall back to the basic alias
// guesses, and one warning says so.
const GRAPH_BUDGET = 20_000_000;
export const BUDGET_WARNING = "Stopped reading tsconfig/jsconfig files after using this graph's work budget, so some files use the basic alias guesses";

export function createBudget(limit = GRAPH_BUDGET) {
  let used = 0;
  let over = false;
  return {
    limit,
    get used() {
      return used;
    },
    get exhausted() {
      return over;
    },
    get remaining() {
      return Math.max(0, limit - used);
    },
    // Returns false, and stays false, once the budget is used up.
    spend(units) {
      if (over) return false;
      used += units;
      if (used > limit) over = true;
      return !over;
    },
  };
}

// Downloading a file costs one unit per byte plus a fixed 20,000 for the request itself, so the
// budget also caps the network work: at most 1,000 config and package.json downloads, or 20 MB,
// for a whole graph. (The largest of our test repos, shadcn/ui, needs 150 for all 4,603 files.)
// Parsing a downloaded file costs one unit per byte again.
const DOWNLOAD_COST = 20_000;
const downloadCost = (bytes) => DOWNLOAD_COST + bytes;

// Replaces each `*` in a target with `star`, or returns null when the result would be longer
// than MAX_PATH_LENGTH. The length is worked out before the string is built.
export function expandStar(target, star, all = false) {
  if (typeof target !== "string" || target.length > MAX_PATH_LENGTH) return null;
  if (star === undefined) return target;
  const count = all ? target.split("*").length - 1 : target.includes("*") ? 1 : 0;
  if (target.length + count * (star.length - 1) > MAX_PATH_LENGTH) return null;
  return all ? target.replaceAll("*", star) : target.replace("*", star);
}

// --- loading from a repo --------------------------------------------------------------

// Works out which config files the import graph needs and downloads them: the tsconfig.json
// or jsconfig.json in every folder above an analysed file, then whatever those extend or
// reference, following chains until nothing new turns up. Workspace package.json files are
// read only when some config extends a package by name, and only until that package is found.
//
// fetchTexts(paths) must resolve to a Map of path -> text; missing paths are reported.
// sizes (optional): Map of path -> bytes from the tree, so the budget is charged before a
// download and an oversized file is never fetched.
// budget (optional): shared with buildImportGraph, so loading and matching draw on one budget.
export async function loadConfigs(treePaths, codePaths, fetchTexts, { sizes, budget = createBudget() } = {}) {
  const tree = new Set(treePaths);
  const texts = new Map();
  const warnings = [];
  const requested = new Set();
  const readManifests = new Set();
  let packages = null;

  // Charges the budget for these files (by size when the tree gives it) and returns the ones
  // that fit, fetched. A single file too big for what is left is skipped on its own, so one
  // huge file doesn't use up the budget that the other configs need.
  const fetchWithin = async (paths) => {
    const allowed = [];
    for (const path of paths) {
      const cost = downloadCost(sizes?.get(path) ?? 0);
      if (sizes?.has(path) && cost > budget.remaining) {
        warnings.push(`${path} is too large to read within this graph's work budget, so it was skipped`);
        continue;
      }
      if (!budget.spend(cost)) break;
      allowed.push(path);
    }
    if (budget.exhausted) warnings.push(BUDGET_WARNING);
    const got = allowed.length ? await fetchTexts(allowed) : new Map();
    for (const [path, text] of got) {
      if (sizes?.has(path)) continue;
      if (!budget.spend(text.length)) {
        got.delete(path);
        warnings.push(BUDGET_WARNING);
      }
    }
    return { allowed, got };
  };

  let queue = [];
  const seenDirs = new Set();
  for (const file of codePaths) {
    for (let d = dirname(file); !seenDirs.has(d); d = dirname(d)) {
      seenDirs.add(d);
      for (const name of CONFIG_NAMES) if (tree.has(join(d, name))) queue.push(join(d, name));
      if (d === "") break;
    }
  }
  // Shallowest first, so the root and shared base configs are read before the budget can run out.
  const byDepth = (a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : 1);

  // No round limit: each config is read once, and the budget bounds the total.
  while (queue.length && !budget.exhausted) {
    const batch = [...new Set(queue)].filter((p) => !requested.has(p)).sort(byDepth);
    batch.forEach((p) => requested.add(p));
    if (!batch.length) break;
    const { allowed, got } = await fetchWithin(batch);
    const next = [];
    const byName = [];
    for (const path of allowed) {
      if (!got.has(path)) {
        if (!budget.exhausted) warnings.push(`${path} could not be downloaded, so its settings were skipped`);
        continue;
      }
      texts.set(path, got.get(path));
      const json = parseJsonc(got.get(path));
      if (!json) continue;
      const dir = dirname(path);
      for (const spec of [json.extends].flat()) {
        if (typeof spec !== "string" || !budget.spend(16)) continue;
        if (isRelative(spec)) extendsCandidates(spec, dir).filter((p) => tree.has(p)).slice(0, 1).forEach((p) => next.push(p));
        else byName.push({ spec, dir });
      }
      for (const ref of Array.isArray(json.references) ? json.references : []) {
        if (typeof ref?.path !== "string" || !budget.spend(16)) continue;
        const hit = referenceCandidates(ref.path, dir).find((p) => tree.has(p));
        if (hit) next.push(hit);
      }
    }
    if (byName.length) {
      // Read workspace package.json files only until every package named in `extends` is found:
      // first folders named like the package ("@repo/typescript-config" in .../typescript-config),
      // then the rest, shallowest first. Each read is paid for from the budget.
      packages ??= new Map();
      const wanted = new Set(byName.map(({ spec }) => splitPackageSpec(spec)[0]).filter((name) => !packages.has(name)));
      if (wanted.size) {
        const lastSegments = new Set([...wanted].map((name) => name.split("/").pop()));
        const manifests = treePaths
          .filter((p) => (p === "package.json" || p.endsWith("/package.json")) && !readManifests.has(p))
          .sort((a, b) => Number(!lastSegments.has(dirname(a).split("/").pop())) - Number(!lastSegments.has(dirname(b).split("/").pop())) || byDepth(a, b));
        for (let i = 0; i < manifests.length && [...wanted].some((name) => !packages.has(name)) && !budget.exhausted; i += 50) {
          const chunk = manifests.slice(i, i + 50);
          chunk.forEach((p) => readManifests.add(p));
          for (const [path, text] of (await fetchWithin(chunk)).got) {
            const info = packageInfo(path, text);
            if (info) packages.set(info.name, [...(packages.get(info.name) ?? []), info]);
          }
        }
      }
    }
    for (const { spec, dir } of byName) {
      const hit = extendsCandidates(spec, dir, packages, budget)?.find((p) => tree.has(p));
      if (hit) next.push(hit);
    }
    queue = next;
  }
  return { texts, packages: packages ?? new Map(), budget, warnings: [...new Set(warnings)] };
}

// --- matching files against include / exclude ----------------------------------------

// Patterns come from any public repo, so matching must stay cheap however they are written.
// A pattern is split into folder segments and matched against the path's segments by
// walking both once, keeping the set of pattern positions still possible (no backtracking):
// the work is at most (pattern segments x path segments) per file, and every step is paid
// for from the graph's budget. Patterns longer than MAX_PATH_LENGTH are ignored with a warning.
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
function compileGlob(pattern, usage, budget) {
  if (pattern.length > MAX_PATH_LENGTH || !budget.spend(pattern.length)) return null;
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
  const include = usage === "include";

  const segMatches = (seg, name) => {
    if (!/[*?]/.test(seg)) return seg === name;
    // A wildcard match is at most (segment x name) steps; pay for that up front.
    if (!budget.spend(seg.length + name.length)) return false;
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

  // Returns true or false, or null when the budget ran out before an answer.
  return (path) => {
    const names = path.split("/");
    let states = close(new Set([0]));
    for (let k = 0; k < names.length; k++) {
      if (!budget.spend(states.size)) return null;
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
      if (budget.exhausted) return null;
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
// options.program: { files, importsOf(file) -> specs, resolve(from, spec, config) -> path }
// lets the lookup see which files a config reaches through imports, as TypeScript does.
// options.budget: the graph's work budget (from loadConfigs), so loading and matching share it.
export function createConfigLookup(texts = new Map(), packages = new Map(), { program = null, budget = createBudget() } = {}) {
  const warnings = new Set();
  const outOfBudget = () => {
    if (budget.exhausted) warnings.add(BUDGET_WARNING);
    return budget.exhausted;
  };
  const memberSets = new Map();
  const compileAll = (path, specs, usage) =>
    specs.flatMap((spec) => {
      const match = compileGlob(spec, usage, budget);
      if (!match && !outOfBudget()) warnings.add(`${path} has an ${usage} pattern that is too long to match safely, so it was ignored`);
      return match ? [match] : [];
    });
  const parsed = new Map();
  const raw = new Map();
  const effective = new Map();
  const byFile = new Map();

  const json = (path) => {
    if (!parsed.has(path)) {
      const text = texts.get(path);
      // Parsing is paid for here as well as at download, so a lookup built straight from
      // texts (as in tests) is bounded too.
      const value = text !== undefined && budget.spend(256 + text.length) ? parseJsonc(text) : null;
      if (text !== undefined && !value && !outOfBudget()) warnings.add(`${path} is not valid JSON, so its settings were skipped`);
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
    if (stack.includes(path)) {
      warnings.add(`${stack.at(-1)} extends ${path} in a loop, so that "extends" was skipped`);
      return null;
    }
    if (stack.length > MAX_EXTENDS_DEPTH) {
      warnings.add(`${stack[0]} has an "extends" chain more than ${MAX_EXTENDS_DEPTH} configs deep, so the rest was skipped`);
      return null;
    }
    const dir = dirname(path);
    const result = { options: {}, files: undefined, include: undefined, exclude: undefined };
    // Later entries of an `extends` array win over earlier ones; the config itself wins over all.
    for (const spec of [config.extends].flat()) {
      if (typeof spec !== "string" || !budget.spend(16)) continue;
      const candidates = extendsCandidates(spec, dir, packages, budget);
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
    if (outOfBudget()) return null;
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
    if (!budget.spend(pathEntries.length * 8)) return null;
    const tooLong = (text) => {
      if (text.length <= MAX_PATH_LENGTH) return false;
      warnings.add(`${path} has a "paths" entry longer than ${MAX_PATH_LENGTH} characters, so it was ignored`);
      return true;
    };
    const patterns = pathEntries
      .filter(([key, targets]) => Array.isArray(targets) && !tooLong(key) && key.split("*").length <= 2)
      .map(([key, targets]) => {
        const [prefix, suffix = null] = key.split("*");
        return {
          prefix,
          suffix,
          targets: targets
            .filter((t) => typeof t === "string" && !tooLong(t))
            .map((t) => (t.startsWith(CONFIG_DIR) ? join(leafDir, t.slice(CONFIG_DIR.length)) : join(pathsBase, t))),
        };
      });

    const isJsconfig = path.split("/").pop() === "jsconfig.json";
    // As in TypeScript, checkJs turns on allowJs unless allowJs is set; jsconfig.json defaults it on.
    const allowJs = opt("allowJs") ? opt("allowJs").value === true : opt("checkJs")?.value === true || isJsconfig;
    const files = base.files ? new Set(base.files.value.map((f) => expand(f, base.files.dir))) : null;
    // TypeScript rejects (and ignores) an include ending in "**", and any spec with ".."
    // after a "**"; we do the same, with a warning.
    // The length is checked first and the rest walks segments once, so a hostile spec can't
    // cost more than its length.
    const valid = (spec, usage) => {
      if (spec.length > MAX_PATH_LENGTH) {
        warnings.add(`${path} has an ${usage} pattern that is too long to match safely, so it was ignored`);
        return false;
      }
      const segs = spec.split("/").filter(Boolean);
      const starStar = segs.indexOf("**");
      const ok = !(starStar !== -1 && segs.slice(starStar + 1).includes("..")) && !(usage === "include" && segs.at(-1) === "**");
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
    };
    effective.set(path, result);
    return result;
  };

  const supported = (config, file) => TS_EXTS.test(file) || FRAMEWORK_EXTS.test(file) || (config.allowJs && JS_EXTS.test(file));

  // Whether the config lists the file itself, through `files` or `include` minus `exclude`.
  const ownsAsRoot = (config, file) => {
    if (config.files?.has(file)) return true;
    if (!supported(config, file)) return false;
    return config.include.some((match) => match(file) === true) && !config.exclude.some((match) => match(file) !== false);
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
        if (!budget.spend(spec.length + 8)) return found;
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

  // A config's references, resolved once per config (each step paid for) and without repeats,
  // so a long references list costs once, not once per file.
  const refTargets = new Map();
  const referencesOf = (path, config) => {
    if (!refTargets.has(path)) {
      const targets = new Set();
      for (const ref of config.references) {
        if (typeof ref?.path !== "string" || !budget.spend(16)) continue;
        const target = referenceCandidates(ref.path, config.dir).find((p) => texts.has(p));
        if (target) targets.add(target);
        else warnings.add(`${path} references "${ref.path}", which is not in this repo`);
      }
      refTargets.set(path, [...targets]);
    }
    return refTargets.get(path);
  };

  // The config itself if it includes the file, else one of its project references (and theirs).
  const ownerFrom = (path, file, seen) => {
    if (seen.has(path)) return null;
    seen.add(path);
    const config = finalize(path);
    if (!config) return null;
    if (owns(config, file)) return config;
    const targets = referencesOf(path, config);
    if (!budget.spend(targets.length)) return null;
    for (const target of targets) {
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
    if (outOfBudget()) return null;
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

  return { configFor, warnings, budget };
}

// Candidate paths for an import, in TypeScript order: an exact key first, then the
// wildcard key with the longest prefix. Targets are already repo-relative.
export function matchPaths(patterns, spec, budget = createBudget()) {
  if (spec.length > MAX_PATH_LENGTH || !budget.spend(patterns.length + spec.length)) return [];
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
  // Each expanded target is paid for before it is built, so a pattern with thousands of
  // targets can't allocate more than the budget allows.
  const out = [];
  for (const t of best.targets) {
    if (!budget.spend(t.length + star.length)) break;
    const expanded = expandStar(t, star);
    if (expanded !== null) out.push(expanded);
  }
  return out;
}
