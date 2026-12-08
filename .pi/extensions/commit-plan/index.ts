import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const require = createRequire(import.meta.url);
const LIB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const { proposeCommitPlan, applyCommitGroup, formatCommitPlan } = require(join(LIB_ROOT, "src", "commit-plan.js"));
const { createCodegraphAdapter } = require(join(LIB_ROOT, "src", "codegraph-adapter.js"));
const { notify } = require(join(LIB_ROOT, "src", "pi-extension-kit.js"));
const codegraph = createCodegraphAdapter();
const pendingCodegraphSyncs = new Set<ReturnType<typeof setTimeout>>();

// A commit changes the indexed revision. Keep the graph fresh in the background
// for the checkout that received it, and never let a failing sync affect the
// commit result.
function scheduleIndexSync(root: string) {
  if (!codegraph.config.enabled || !codegraph.config.autoSync) return;
  let assessment: any;
  try { assessment = codegraph.eligibility({ cwd: root }, {}); } catch { return; }
  if (!assessment.eligible || !assessment.initialized) return;
  const timer = setTimeout(async () => {
    pendingCodegraphSyncs.delete(timer);
    try { await codegraph.sync({ cwd: root }, { path: root, quiet: true, trigger: "commit" }); }
    catch (error: any) { try { codegraph.recordCodegraphError(root, "commit", error); } catch {} }
  }, 0);
  pendingCodegraphSyncs.add(timer);
}

// Session mining: 1 commit in 549 git invocations - work accumulates in big
// uncommitted trees and gets hand-chunked into logical commits later. This
// proposes the groups; the model refines messages and applies group by group.
const ENABLED = process.env.PI_COMMIT_PLAN !== "0";

export default function commitPlan(pi: ExtensionAPI) {
  pi = require("../../../src/pi-extension-kit.js").instrumentExtensionCommands(pi) as ExtensionAPI;
  if (!ENABLED) return;
  pi.on("session_shutdown" as any, () => { for (const timer of pendingCodegraphSyncs) clearTimeout(timer); pendingCodegraphSyncs.clear(); });
  pi.registerCommand("commit-plan", { description: "Propose logically grouped commits for the current working tree", handler: async (_args: string, ctx: any) => {
    try { notify(ctx, formatCommitPlan(proposeCommitPlan(ctx.cwd)), "info"); }
    catch (error: any) { notify(ctx, error.message || String(error), "warning"); }
  }});
  pi.registerTool({
    name: "commit_plan",
    label: "Commit planner",
    description: "Group the working tree's committable changes into logical commits (source+test pairs, docs, scripts) and apply them one group at a time. Call plan immediately before apply, refine the starter message, and pass exactly one returned file group. Harness runtime state under .pi is rejected; tracked project extension source under .pi/extensions remains committable.",
    parameters: Type.Object({
      operation: Type.Union([Type.Literal("plan"), Type.Literal("apply")]),
      files: Type.Optional(Type.Array(Type.String(), { description: "Exactly one current file group returned by operation=plan. .pi runtime paths (except project extension source) and stale/unchanged paths are rejected." })),
      message: Type.Optional(Type.String({ description: "Refined commit message (apply)" })),
    }),
    async execute(_id: string, params: any, _signal: any, _update: any, ctx: any) {
      if (params.operation === "apply") {
        const details = applyCommitGroup(ctx.cwd, params.files, params.message);
        scheduleIndexSync(details.root);
        return { content: [{ type: "text", text: `committed: ${details.head}` }], details };
      }
      const details = proposeCommitPlan(ctx.cwd);
      return { content: [{ type: "text", text: formatCommitPlan(details) }], details };
    },
  });
}
