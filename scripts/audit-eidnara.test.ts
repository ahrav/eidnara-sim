import { expect, test } from "bun:test";
import { join } from "node:path";

const run = (...args: string[]) =>
    Bun.spawnSync(["bun", join(import.meta.dir, "audit-eidnara.ts"), ...args], {
        stdout: "pipe",
        stderr: "pipe",
    });

test("the audit takes a variant table by its name in VARIANT_TABLES and refuses any other name", () => {
    for (const name of ["W15_VARIANTS", "toString"]) {
        const r = run(".", "HEAD", "eval/w15", name);
        expect([name, r.exitCode]).toEqual([name, 64]);
        const err = r.stderr.toString();
        expect(err.startsWith(`${name} names no variant table\n`)).toBe(true);
        expect(err).toContain(
            "variant tables, the audited build's own by default: DAEMON_VARIANTS, NUMBERED_BLOCK_VARIANTS",
        );
    }
    expect(run(".", "HEAD", "eval/w15", "DAEMON_VARIANTS", "extra").exitCode).toBe(64);
});
