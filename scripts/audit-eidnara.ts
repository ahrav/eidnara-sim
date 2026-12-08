import { auditEidnara, renderAudit } from "../src/hosts/audit";
import {
    AUDITED_BUILDS,
    auditedBuild,
    VARIANT_TABLES,
    type VariantRecord,
} from "../src/hosts/profiles";

const BUILDS = AUDITED_BUILDS.map((b) => `${b.label} (${b.commit})`).join(", ");
const TABLES = Object.keys(VARIANT_TABLES).join(", ");
const USAGE = `usage: bun scripts/audit-eidnara.ts <eidnara checkout> [<commit> [<audited build> [<variant table>]]]\naudited builds, the first by default: ${BUILDS}\nvariant tables, the audited build's own by default: ${TABLES}`;
const [checkout, commit = "HEAD", from, table, ...rest] = process.argv.slice(2);
if (!checkout || rest.length > 0 || checkout.startsWith("--")) {
    console.error(USAGE);
    process.exit(64);
}
try {
    const build = from === undefined ? AUDITED_BUILDS[0] : auditedBuild(from);
    if (!build) throw new Error(`${from} names no audited build`);
    const variants =
        table === undefined
            ? build.variants
            : Object.hasOwn(VARIANT_TABLES, table)
              ? VARIANT_TABLES[table]
              : undefined;
    if (!variants) throw new Error(`${table} names no variant table`);
    const report = auditEidnara(
        checkout,
        commit,
        build.commit,
        variants as Record<string, VariantRecord>,
    );
    const heading = table === undefined ? build.label : `${build.label}, table ${table}`;
    console.log(`build:     ${heading}\n${renderAudit(report, build.label)}`);
    process.exit({ unchanged: 0, reread: 1, broken: 2 }[report.verdict]);
} catch (caught) {
    console.error(`${(caught as Error).message}\n${USAGE}`);
    process.exit(64);
}
