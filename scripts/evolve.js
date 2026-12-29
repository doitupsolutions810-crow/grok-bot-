// The agents' evolution loop — observe -> conclude -> propose.
// The report is a bounded, symlink-resistant summary of replayable run logs.
// It proposes work only; it never changes code, model routing, or permissions.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { generateEvolutionReport } from "./evolve-report.js";

export { generateEvolutionReport };

const DATA = process.env.DATA_DIR || "/app/data";
const SKILLS = process.env.SKILLS_DIR || "/app/skills";

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { markdown } = generateEvolutionReport(DATA, SKILLS);
  console.log(markdown);
  if (process.argv.includes("--check")) console.log("[evolve] bounded report scan OK");
}
