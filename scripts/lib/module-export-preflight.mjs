// The deterministic suite imports the linked runtime's built dist, not its
// sources. When that dist predates the source it was built from, the import
// fails inside several unrelated test files at once and the real cause — a stale
// artifact — is buried under their assertions. A preflight resolves the
// specifier from the directory the tests import from and names the missing
// export before any test runs.
import { spawnSync } from "node:child_process";

/**
 * Checks that `specifier` resolves from `fromDir` and exposes `exportName`.
 *
 * The probe is a child ESM process started in `fromDir`, so it walks the same
 * `exports` map and `node_modules` chain the tests do. `detail` carries the
 * probe's own report (`MISSING_EXPORT` or `IMPORT_FAILED`) when it fails.
 */
export function verifyModuleExport({ specifier, exportName, fromDir, timeoutMs = 60_000 }) {
	const probe = `
const specifier = ${JSON.stringify(specifier)};
const exportName = ${JSON.stringify(exportName)};
let mod;
try {
  mod = await import(specifier);
} catch (error) {
  console.error("IMPORT_FAILED " + specifier + ": " + (error?.message ?? String(error)));
  process.exit(2);
}
if (mod[exportName] === undefined) {
  console.error("MISSING_EXPORT " + specifier + " does not export " + exportName);
  process.exit(1);
}
`;
	const result = spawnSync(process.execPath, ["--input-type=module", "-e", probe], {
		cwd: fromDir,
		encoding: "utf8",
		timeout: timeoutMs,
		killSignal: "SIGTERM",
	});
	if (result.status === 0) return { ok: true };
	if (result.error?.code === "ETIMEDOUT") return { ok: false, detail: `probe timed out after ${timeoutMs / 1000} s` };
	const detail = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
	return { ok: false, detail: detail || `probe exited ${result.status}` };
}
