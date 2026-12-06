import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { AUDITED_BUILDS, auditedBuild } from "../src/hosts/profiles";
import { bindBuilds, parseQualification, qualificationHash } from "../src/prereg/qualification";
import { loadPrereg, loadQualification } from "../src/scenario/inputs";

const BUILDS = AUDITED_BUILDS.map((b) => `${b.label} (${b.commit})`).join(", ");
const USAGE = `usage: bun scripts/bind-builds.ts [--new-campaign] <current build> <reference build> <registration>...
Writes the next revision of each registration under prereg/ with a builds section: its daemon arms
run on <current build> and are contrasted with themselves on <reference build>. A registration that
names builds is bound again only with --new-campaign, and its output line names the revision and
build it replaces, for the revisions table of docs/scenario.md. A build is named by its label or
commit in AUDITED_BUILDS: ${BUILDS}`;
const NEW_CAMPAIGN = "--new-campaign";
const newCampaign = process.argv.includes(NEW_CAMPAIGN);
const [current, reference, ...ids] = process.argv.slice(2).filter((a) => a !== NEW_CAMPAIGN);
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
        const next = parseQualification(
            bindBuilds(q, ref(current), ref(reference), newCampaign),
            loadPrereg(q.tier, dir),
        );
        const replaced = q.builds
            ? ` new campaign over revision ${q.revision} (${q.builds.current.label} ${q.builds.current.commit})`
            : "";
        return { next, replaced };
    });
    for (const { next, replaced } of revisions) {
        writeFileSync(join(dir, `${next.id}.json`), `${JSON.stringify(next, null, 4)}\n`);
        console.log(`${next.id}: revision ${next.revision} ${qualificationHash(next)}${replaced}`);
    }
} catch (caught) {
    console.error(`${(caught as Error).message}\n${USAGE}`);
    process.exit(64);
}
