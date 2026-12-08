import { expect, test } from "bun:test";
import { join } from "node:path";
import type { auditEidnara } from "../src/hosts/audit";
import { AUDITED_BUILDS, DAEMON_VARIANTS, NUMBERED_BLOCK_VARIANTS } from "../src/hosts/profiles";
import { runAudit } from "./audit-eidnara";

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

test("the audit reads the probes of the table its fourth argument names, and the build's own by default", () => {
    const read: unknown[] = [];
    const audit: typeof auditEidnara = (checkout, candidate, audited = "", variants = {}) => {
        read.push(variants);
        return { checkout, audited, candidate, variants: [], verdict: "reread" };
    };
    const w15 = AUDITED_BUILDS[0];
    const out = [
        runAudit(["eidnara", "c0ffee", "eval/w15", "NUMBERED_BLOCK_VARIANTS"], audit),
        runAudit(["eidnara", "c0ffee", "eval/w15", "DAEMON_VARIANTS"], audit),
        runAudit(["eidnara", "c0ffee", "eval/w15"], audit),
    ];
    expect(read.map((v) => v === NUMBERED_BLOCK_VARIANTS)).toEqual([true, false, false]);
    expect([read[1], read[2]]).toEqual([DAEMON_VARIANTS, w15?.variants]);
    expect([read[1] === DAEMON_VARIANTS, read[2] === w15?.variants]).toEqual([true, true]);
    expect(out.map((o) => [o.code, o.stdout?.split("\n")[0]])).toEqual([
        [1, "build:     eval/w15, table NUMBERED_BLOCK_VARIANTS"],
        [1, "build:     eval/w15, table DAEMON_VARIANTS"],
        [1, "build:     eval/w15"],
    ]);
    expect(out[0]?.stdout).toContain("under its own label with variants NUMBERED_BLOCK_VARIANTS:");
    expect(out[1]?.stdout).toContain("set the commit of the eval/w15 entry of AUDITED_BUILDS");
    expect(runAudit(["eidnara", "c0ffee", "eval/w15", "toString"], audit).code).toBe(64);
    expect(read).toHaveLength(3);
});
