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

/**
 * The audit the command-line arguments name, run through `audit`: its exit code (0 unchanged,
 * 1 reread, 2 broken, 64 a usage or audit error) and the text for standard output or error.
 */
export function runAudit(
    args: string[],
    audit: typeof auditEidnara = auditEidnara,
): { code: number; stdout?: string; stderr?: string } {
    const [checkout, commit = "HEAD", from, table, ...rest] = args;
    if (!checkout || rest.length > 0 || checkout.startsWith("--"))
        return { code: 64, stderr: USAGE };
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
        const report = audit(
            checkout,
            commit,
            build.commit,
            variants as Record<string, VariantRecord>,
        );
        const heading = table === undefined ? build.label : `${build.label}, table ${table}`;
        const override = variants === build.variants ? undefined : table;
        return {
            code: { unchanged: 0, reread: 1, broken: 2 }[report.verdict],
            stdout: `build:     ${heading}\n${renderAudit(report, build.label, override)}`,
        };
    } catch (caught) {
        return { code: 64, stderr: `${(caught as Error).message}\n${USAGE}` };
    }
}

if (import.meta.main) {
    const { code, stdout, stderr } = runAudit(process.argv.slice(2));
    if (stdout !== undefined) console.log(stdout);
    if (stderr !== undefined) console.error(stderr);
    process.exit(code);
}
