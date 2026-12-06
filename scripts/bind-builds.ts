import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { AUDITED_BUILDS, auditedBuild } from "../src/hosts/profiles";
import { bindBuilds, parseQualification, qualificationHash } from "../src/prereg/qualification";
import { loadPrereg, loadQualification } from "../src/scenario/inputs";

const BUILDS = AUDITED_BUILDS.map((b) => `${b.label} (${b.commit})`).join(", ");
const USAGE = `usage: bun scripts/bind-builds.ts <current build> <reference build> <registration>...
Writes the next revision of each registration under prereg/ with a builds section: its daemon arms
run on <current build> and are contrasted with themselves on <reference build>. A build is named by
its label or commit in AUDITED_BUILDS: ${BUILDS}`;
const [current, reference, ...ids] = process.argv.slice(2);
if (!current || !reference || ids.length === 0 || current.startsWith("--")) {
    console.error(USAGE);
    process.exit(64);
}
try {
    const ref = (name: string) => {
        const build = auditedBuild(name);
        if (!build) throw new Error(`${name} names no audited build`);
        return { label: build.label, commit: build.commit };
    };
    const dir = resolve(import.meta.dir, "../prereg");
    // Every revision is validated before the first file is written, so a refusal leaves prereg/ whole.
    const revisions = ids.map((id) => {
        const q = loadQualification(id, dir);
        return parseQualification(
            bindBuilds(q, ref(current), ref(reference)),
            loadPrereg(q.tier, dir),
        );
    });
    for (const q of revisions) {
        writeFileSync(join(dir, `${q.id}.json`), `${JSON.stringify(q, null, 4)}\n`);
        console.log(`${q.id}: revision ${q.revision} ${qualificationHash(q)}`);
    }
} catch (caught) {
    console.error(`${(caught as Error).message}\n${USAGE}`);
    process.exit(64);
}
