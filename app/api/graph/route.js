import { loadTree, loadFiles, isCodeFile, repoParams } from "@/lib/github.js";
import { buildImportGraph } from "@/lib/deps.js";
import { loadConfigs } from "@/lib/tsconfig.js";
import { sharedCache } from "@/lib/cache.js";
import { jsonError } from "@/lib/llm.js";

const cache = sharedCache("graphs", { max: 50, ttl: 24 * 60 * 60 * 1000 });
const MAX_FILES = 600;

export async function POST(req) {
  try {
    const { owner, repo, sha } = repoParams(await req.json());
    const graph = await cache.wrap(`${owner}/${repo}@${sha}`, async () => {
      const { files } = await loadTree(owner, repo, sha);
      const code = files.filter((f) => isCodeFile(f.path) && f.size < 200000).map((f) => f.path);
      const hasGoMod = files.some((f) => f.path === "go.mod");
      const analysed = code.slice(0, MAX_FILES);
      // The configs TypeScript would look at for these files, plus everything they extend or reference.
      const [configs, contents] = await Promise.all([
        loadConfigs(
          files.map((f) => f.path),
          analysed,
          (paths) => loadFiles(owner, repo, sha, paths, 8),
          { sizes: new Map(files.map((f) => [f.path, f.size])) },
        ),
        loadFiles(owner, repo, sha, [...analysed, ...(hasGoMod ? ["go.mod"] : [])], 16),
      ]);

      const goMod = contents.get("go.mod");
      contents.delete("go.mod");
      const { nodes, edges, warnings } = buildImportGraph(contents, goMod?.match(/^module\s+(\S+)/m)?.[1], configs);

      return {
        nodes,
        edges,
        warnings,
        analyzedFiles: contents.size,
        totalCodeFiles: code.length,
      };
    });
    return Response.json(graph);
  } catch (error) {
    console.error("POST /api/graph:", error);
    return jsonError(error.message, error.status || 500);
  }
}
