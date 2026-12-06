import { expect, test } from "bun:test";
import { auditedBuild, capabilitiesOf, capabilityGaps, DAEMON_VARIANTS } from "../hosts/profiles";
import { loadPrereg, loadQualification } from "../scenario/inputs";
import {
    bindBuilds,
    buildRefusal,
    promptCachingOf,
    QUALIFICATIONS,
    qualificationHash,
    qualificationSeed,
    RANKING_GATE_ITEMS,
    referenceBuildArms,
    referenceErrors,
    sideModelsOf,
    validateQualification,
} from "./qualification";
import { preregistrationHash } from "./validate";

const S = loadPrereg("S");
const Q = loadQualification("Q");
const edit = (patch: (q: Record<string, unknown>) => void) => {
    const q = structuredClone(Q) as unknown as Record<string, unknown>;
    patch(q);
    return validateQualification(q, S);
};
/** Edits a copy without its optional sections, whose checks read the arms an edit replaces. */
const editArms = (patch: (q: Record<string, unknown>) => void) =>
    edit((q) => {
        for (const k of ["aa_controls", "holdout", "ranking_gate", "no_source_control"]) {
            delete q[k];
        }
        patch(q);
    });

test("Q binds the current S pre-registration and runs the three delivery modes it can", () => {
    expect(validateQualification(Q, S)).toEqual([]);
    expect(Q.tier_preregistration_sha256).toBe(preregistrationHash(S));
    expect(Q.arms.run).toEqual(["host", "eidnara", "host-oracle"]);
    expect(Q.controls).toEqual(["wrong-project-lookup"]);
    expect(qualificationHash(Q)).toMatch(/^[0-9a-f]{64}$/);
});

test("a stale tier digest, a foreign seed or host, and an unknown field are refused", () => {
    expect(edit((q) => (q.tier_preregistration_sha256 = "0".repeat(64)))[0]).toMatch(
        /hashes to 2a9773e7/,
    );
    expect(edit((q) => (q.seeds = [101, 201]))).toContain("seeds: 201 is not a S seed");
    expect(edit((q) => (q.hosts = ["opencode", "cursor"]))[0]).toMatch(
        /^hosts\[?.*expected one of/,
    );
    expect(edit((q) => (q.extra = 1))).toContain("extra: unknown field");
});

test("an arm without a profile or with a capability gap cannot be registered", () => {
    const run = (arms: string[]) =>
        editArms((q) => {
            q.arms = { run: arms, order_by_seed: [arms, [...arms].reverse()] };
            q.contrasts = [[arms[1], arms[0]]];
        });
    expect(run(["host", "eidnara-x"])).toContain("arms.run: eidnara-x has no profile");
    expect(run(["host", "eidnara-search"])).toEqual([]);
    expect(run(["host", "eidnara-hybrid"])).toEqual([]);
    const fixture = DAEMON_VARIANTS["direct-host-fixture"];
    fixture.memory_injection = "always-on";
    try {
        const gaps = run(["host", "eidnara-search"]);
        expect(gaps).toHaveLength(1);
        expect(gaps[0]).toMatch(
            /eidnara-search \(explicit-search-only\) needs memory_injection=switchable/,
        );
    } finally {
        fixture.memory_injection = "switchable";
    }
});

test("orders must permute the run arms, and contrasts must cross delivery modes or search routes", () => {
    expect(
        editArms((q) => {
            (q.arms as { order_by_seed: string[][] }).order_by_seed = [
                ["host", "eidnara"],
                ["host"],
            ];
        }),
    ).toEqual([
        "arms.order_by_seed[0]: is not a permutation of arms.run",
        "arms.order_by_seed[1]: is not a permutation of arms.run",
    ]);
    expect(editArms((q) => (q.contrasts = [["eidnara", "eidnara-kl"]]))).toEqual([
        "contrasts[0]: both arms must be run arms",
    ]);
    expect(
        editArms((q) => {
            q.arms = {
                run: ["host", "eidnara", "eidnara-kl"],
                order_by_seed: [
                    ["host", "eidnara", "eidnara-kl"],
                    ["eidnara-kl", "eidnara", "host"],
                ],
            };
            q.contrasts = [["eidnara-kl", "eidnara"]];
        }),
    ).toEqual(["contrasts[0]: eidnara-kl and eidnara deliver and search the same way"]);
    expect(
        editArms((q) => {
            q.arms = {
                run: ["host", "eidnara", "eidnara-hybrid"],
                order_by_seed: [
                    ["host", "eidnara", "eidnara-hybrid"],
                    ["eidnara-hybrid", "eidnara", "host"],
                ],
            };
            q.contrasts = [["eidnara-hybrid", "eidnara"]];
        }),
    ).toEqual([]);
});

test("revision 5 re-pins S revision 9 and keeps host as the no-source control", () => {
    expect(Q.revision).toBe(5);
    expect(Q.no_source_control).toBe("host");
    expect(qualificationSeed(Q, 102)).toEqual({
        order: ["host-oracle", "eidnara", "host"],
        run: ["host", "eidnara", "host-oracle"],
        pairs: [
            ["host", "host"],
            ["eidnara", "eidnara"],
        ],
        holdout: false,
    });
    expect(qualificationSeed(Q, 101)?.pairs).toEqual([]);
    expect(qualificationSeed(Q, 103)).toEqual({
        order: ["eidnara", "host"],
        run: ["host", "eidnara"],
        pairs: [],
        holdout: true,
    });
    expect(qualificationSeed(Q, 104)).toBeNull();
    expect(S.seeds).not.toContain(103);
    expect(Q.ranking_gate).toEqual({
        order: ["host-oracle", "eidnara", "host"],
        items: [...RANKING_GATE_ITEMS],
    });
});

test("the no-source control must be a run arm that delivers no memory", () => {
    const control = (value: unknown) => edit((q) => (q.no_source_control = value));
    expect(control("eidnara")).toEqual([
        "no_source_control: eidnara delivers automatic; expected none",
    ]);
    expect(control("host-oracle")).toEqual([
        "no_source_control: host-oracle delivers oracle-context; expected none",
    ]);
    expect(control("eidnara-kl")).toEqual(["no_source_control: expected a run arm"]);
    expect(control(7)).toEqual(["no_source_control: expected a run arm"]);
    expect(edit((q) => delete q.no_source_control)).toEqual([]);
});

test("A/A seeds and pairs, hold-out seeds and orders, and the ranking gate are checked", () => {
    const section = (field: string, value: unknown) => edit((q) => (q[field] = value));
    expect(section("aa_controls", { seeds: [103], pairs: [["host", "host"]] })).toEqual([
        "aa_controls.seeds: 103 is not a registered seed",
    ]);
    expect(section("aa_controls", { seeds: [102], pairs: [["host", "eidnara"]] })).toEqual([
        "aa_controls.pairs[0]: expected one run arm twice",
    ]);
    expect(section("aa_controls", { seeds: [102] })).toEqual(["aa_controls.pairs: missing"]);
    const holdout = (h: Record<string, unknown>) =>
        section("holdout", {
            seeds: [103],
            arms: ["host", "eidnara"],
            order_by_seed: [["eidnara", "host"]],
            pooled: false,
            ...h,
        });
    expect(holdout({ seeds: [102] })).toEqual(["holdout.seeds: 102 is a registered seed"]);
    expect(
        holdout({ arms: ["host", "eidnara-kl"], order_by_seed: [["host", "eidnara-kl"]] }),
    ).toEqual(["holdout.arms: eidnara-kl is not a run arm"]);
    expect(holdout({ order_by_seed: [["host"]] })).toEqual([
        "holdout.order_by_seed[0]: is not a permutation of holdout.arms",
    ]);
    expect(holdout({ seeds: [103, 104] })).toEqual([
        "holdout.order_by_seed: needs one order per hold-out seed",
    ]);
    expect(holdout({ pooled: true })[0]).toMatch(/^holdout\.pooled: /);
    const gate = (g: Record<string, unknown>) =>
        section("ranking_gate", {
            order: ["host-oracle", "eidnara", "host"],
            items: [...RANKING_GATE_ITEMS],
            ...g,
        });
    expect(gate({ order: ["eidnara", "host-oracle", "host"] })).toEqual([
        "ranking_gate.order: expected run arms delivering oracle-context, automatic, none, in that order",
    ]);
    expect(gate({ items: ["P1", "P2"] })[0]).toMatch(/^ranking_gate\.items/);
    expect(gate({ items: ["P1"] })).toEqual([
        `ranking_gate.items: expected ${RANKING_GATE_ITEMS.join(", ")}`,
    ]);
});

test("H binds the current M pre-registration and runs fresh seeds on the held-out corpus", () => {
    const M = loadPrereg("M");
    const H = loadQualification("H");
    expect(validateQualification(H, M)).toEqual([]);
    expect(H.tier_preregistration_sha256).toBe(preregistrationHash(M));
    expect(H.corpus).toBe("held-out");
    expect(H.seeds.filter((s) => M.seeds.includes(s))).toEqual([]);
    expect(Q.corpus).toBeUndefined();
    const editH = (patch: (q: Record<string, unknown>) => void) => {
        const q = structuredClone(H) as unknown as Record<string, unknown>;
        patch(q);
        return validateQualification(q, M);
    };
    expect(editH((q) => (q.seeds = [601, 201]))).toContain(
        "seeds: 201 is a M seed, which compiles from the diagnosed corpus",
    );
    expect(editH((q) => (q.corpus = "fresh"))[0]).toMatch(
        /^corpus: expected one of diagnosed, held-out/,
    );
    expect(edit((q) => (q.corpus = "held-out"))).toContain(
        "seeds: 101 is a S seed, which compiles from the diagnosed corpus",
    );
    expect(edit((q) => (q.corpus = "diagnosed"))).toEqual([]);
    expect(
        editH((q) => {
            q.holdout = { seeds: [201], arms: ["host"], order_by_seed: [["host"]], pooled: false };
        }),
    ).toEqual(["holdout.seeds: 201 is a M seed, which compiles from the diagnosed corpus"]);
});

test("C8 runs fresh diagnosed seeds, and C8H three of H's held-out seeds, over the four c8 arms", () => {
    const M = loadPrereg("M");
    const H = loadQualification("H");
    const C8 = loadQualification("C8");
    const C8H = loadQualification("C8H");
    for (const q of [C8, C8H]) {
        expect(validateQualification(q, M)).toEqual([]);
        expect(q.tier_preregistration_sha256).toBe(preregistrationHash(M));
        expect(q.arms.run).toEqual(["host", "eidnara", "eidnara-hybrid", "eidnara-search"]);
        expect(q.contrasts).toEqual([
            ["eidnara", "host"],
            ["eidnara-hybrid", "eidnara"],
            ["eidnara", "eidnara-search"],
        ]);
        expect(q.analysis?.unit).toBe("run");
    }
    expect(C8.corpus).toBe("diagnosed");
    expect(C8.fresh_seeds).toBe(true);
    expect(C8.seeds.filter((s) => M.seeds.includes(s))).toEqual([]);
    expect(C8H.corpus).toBe("held-out");
    expect(C8H.seeds.every((s) => H.seeds.includes(s))).toBe(true);
    expect(C8.seeds.filter((s) => C8H.seeds.includes(s))).toEqual([]);
    expect(C8.replicates).toEqual({ seeds: [204, 206], arms: ["host", "eidnara"] });
});

test("C8X and C8XH rerun the hybrid arm alone over C8's and C8H's seeds, with c8 as reference", () => {
    const M = loadPrereg("M");
    const pairs = [
        [loadQualification("C8X"), loadQualification("C8")],
        [loadQualification("C8XH"), loadQualification("C8H")],
    ] as const;
    for (const [rerun, original] of pairs) {
        expect(validateQualification(rerun, M)).toEqual([]);
        expect(rerun.arms.run).toEqual(["eidnara-hybrid"]);
        expect(rerun.contrasts).toEqual([]);
        expect(rerun.seeds).toEqual(original.seeds);
        expect(rerun.corpus).toBe(original.corpus);
        expect(rerun.fresh_seeds).toBe(original.fresh_seeds);
        // The controls decide the compiled items, so the rerun's scenarios match the original's.
        expect(rerun.controls).toEqual(original.controls);
        expect(rerun.analysis?.reference).toEqual({ campaign: "c8", level: "seed" });
        expect(rerun.analysis?.harm_probes).toEqual(original.analysis?.harm_probes);
        expect(rerun.reference_runs).toEqual({
            registration: original.id,
            contrasts: [["eidnara-hybrid", "eidnara"]],
        });
        expect(referenceErrors(rerun, original)).toEqual([]);
    }
    // The rerun keeps its reference registration's seeds, split, and controls, and pairs with one of
    // its run arms.
    const [C8X, C8] = pairs[0];
    const H = loadQualification("H");
    expect(referenceErrors(C8X, { ...C8, seeds: [204, 206] })).toEqual([
        "reference_runs: seeds differs from C8's",
    ]);
    expect(referenceErrors(C8X, { ...C8, controls: [] as never[] })).toEqual([
        "reference_runs: controls differs from C8's",
    ]);
    expect(referenceErrors(C8X, H)).toEqual([
        "reference_runs: corpus differs from H's",
        "reference_runs: fresh_seeds differs from H's",
        "reference_runs: seeds differs from H's",
    ]);
    expect(referenceErrors(C8X, { ...C8, arms: { run: ["host"], order_by_seed: [] } })).toEqual([
        "reference_runs.contrasts[0]: eidnara is not a C8 run arm",
    ]);
    const edit = (patch: (q: Record<string, unknown>) => void) => {
        const q = structuredClone(C8X) as unknown as Record<string, unknown>;
        patch(q);
        return validateQualification(q, M);
    };
    expect(
        edit((q) => {
            q.arms = {
                run: ["eidnara-hybrid", "eidnara"],
                order_by_seed: C8X.seeds.map(() => ["eidnara-hybrid", "eidnara"]),
            };
            q.analysis = {
                ...(C8X.analysis as object),
                cost_per_arm_seed_usd: { "eidnara-hybrid": 5489, eidnara: 5489 },
            };
        }),
    ).toEqual(["contrasts: a registration that runs two or more arms names a contrast"]);
    expect(edit((q) => delete q.reference_runs)).toEqual([
        "contrasts: a one-arm registration names its contrasts in reference_runs",
    ]);
    const runs = (contrasts: string[][], registration = "C8") =>
        edit((q) => (q.reference_runs = { registration, contrasts }));
    expect(runs([["eidnara-hybrid", "eidnara"]], "C8X")).toEqual([
        "reference_runs.registration: names this registration",
    ]);
    expect(runs([["eidnara", "host"]])).toEqual([
        "reference_runs.contrasts[0]: eidnara is not a run arm",
    ]);
    expect(runs([["eidnara-hybrid", "nope"]])).toEqual([
        "reference_runs.contrasts[0]: nope has no profile",
    ]);
});

test("fresh seeds, replicates, and the analysis plan are checked against the registration", () => {
    const M = loadPrereg("M");
    const C8 = loadQualification("C8");
    const editC = (patch: (q: Record<string, unknown>) => void) => {
        const q = structuredClone(C8) as unknown as Record<string, unknown>;
        patch(q);
        return validateQualification(q, M);
    };
    expect(editC((q) => (q.seeds = [201, 206, 207, 208, 209]))).toContain(
        "seeds: 201 is a M seed, and a fresh-seed registration runs none",
    );
    expect(editC((q) => delete q.fresh_seeds)).toContain("seeds: 204 is not a M seed");
    expect(editC((q) => (q.fresh_seeds = false))).toContain("fresh_seeds: expected true");
    expect(editC((q) => (q.corpus = "held-out"))).toContain(
        "fresh_seeds: a held-out registration's seeds lie outside the tier's already",
    );
    expect(editC((q) => (q.replicates = { seeds: [205], arms: ["host"] }))).toEqual([
        "replicates.seeds: 205 is not a registered seed",
    ]);
    expect(editC((q) => (q.replicates = { seeds: [204], arms: ["host-oracle"] }))).toEqual([
        "replicates.arms: host-oracle is not a run arm",
    ]);
    const analysis = C8.analysis as unknown as Record<string, unknown>;
    expect(
        editC((q) => (q.analysis = { ...analysis, budget_usd: { low: 300000, high: 204000 } })),
    ).toEqual(["analysis.budget_usd: low exceeds high"]);
    expect(
        editC((q) => (q.analysis = { ...analysis, cost_per_arm_seed_usd: { host: 5735 } })),
    ).toEqual(["analysis.cost_per_arm_seed_usd: expected one cost per run arm"]);
    expect(editC((q) => (q.analysis = { ...analysis, harm_probes: ["P99"] }))[0]).toMatch(
        /^analysis\.harm_probes/,
    );
    expect(editC((q) => (q.analysis = { ...analysis, unit: "item" }))[0]).toMatch(
        /^analysis\.unit/,
    );
});

test("W2S and W2SH compare one arm across two audited builds on fresh S seeds", () => {
    const S = loadPrereg("S");
    const Q = loadQualification("Q");
    const H = loadQualification("H");
    const W2S = loadQualification("W2S");
    const W2SH = loadQualification("W2SH");
    const used = [...S.seeds, ...Q.seeds, ...(Q.holdout?.seeds ?? [])];
    for (const q of [W2S, W2SH]) {
        expect(validateQualification(q, S)).toEqual([]);
        expect(q.arms.run).toEqual(["host", "eidnara", "eidnara-hybrid"]);
        expect(q.controls).toEqual(["wrong-project-lookup"]);
        expect(q.no_source_control).toBe("host");
        expect(q.seeds.filter((s) => used.includes(s) || H.seeds.includes(s))).toEqual([]);
        // The registration names the builds its runs bind by the commits the capability tables hold.
        expect(q.builds?.current).toEqual({
            label: "eval/w2",
            commit: auditedBuild("eval/w2")?.commit as string,
        });
        expect(q.builds?.reference).toEqual({
            label: "eval/c8",
            commit: auditedBuild("eval/c8")?.commit as string,
        });
        expect(q.builds?.contrasts).toEqual([
            ["eidnara", "eidnara"],
            ["eidnara-hybrid", "eidnara"],
        ]);
        expect(referenceBuildArms(q)).toEqual(["eidnara"]);
    }
    expect(W2S.corpus).toBe("diagnosed");
    expect(W2S.fresh_seeds).toBe(true);
    expect(W2S.seeds).toHaveLength(2);
    expect(W2SH.corpus).toBe("held-out");
    expect(W2SH.seeds).toHaveLength(1);
});

test("W2S2 and W2S2H rerun the focused run's seeds on the current build and add one fresh seed each", () => {
    const S = loadPrereg("S");
    const Q = loadQualification("Q");
    const H = loadQualification("H");
    const pairs = [
        [loadQualification("W2S2"), loadQualification("W2S")],
        [loadQualification("W2S2H"), loadQualification("W2SH")],
    ] as const;
    const used = [...S.seeds, ...Q.seeds, ...(Q.holdout?.seeds ?? []), ...H.seeds];
    for (const [rerun, first] of pairs) {
        expect(validateQualification(rerun, S)).toEqual([]);
        expect(rerun.corpus).toBe(first.corpus);
        expect(rerun.arms.run).toEqual(first.arms.run);
        expect(rerun.contrasts).toEqual(first.contrasts);
        expect(rerun.controls).toEqual(first.controls);
        expect(rerun.no_source_control).toBe(first.no_source_control);
        expect(rerun.arms.order_by_seed).toHaveLength(rerun.seeds.length);
        // The first run's seeds lead, and exactly one seed follows that no registration lists.
        expect(rerun.seeds.slice(0, first.seeds.length)).toEqual(first.seeds);
        const added = rerun.seeds.slice(first.seeds.length);
        expect(added).toHaveLength(1);
        expect(added.filter((s) => used.includes(s))).toEqual([]);
        expect(rerun.builds?.current).toEqual({
            label: "eval/w2b",
            commit: auditedBuild("eval/w2b")?.commit as string,
        });
        expect(rerun.builds?.reference).toEqual(first.builds?.reference);
        expect(rerun.builds?.contrasts).toEqual(first.builds?.contrasts);
        expect(referenceBuildArms(rerun)).toEqual(["eidnara"]);
        const { current, reference } = rerun.builds as NonNullable<typeof rerun.builds>;
        expect(buildRefusal(rerun, current, ["host", "eidnara", "eidnara-hybrid"])).toBeNull();
        expect(buildRefusal(rerun, reference, ["eidnara"])).toBeNull();
        // A clone that holds the first focused run's build is refused for the rerun.
        const earlier = first.builds?.current as NonNullable<typeof first.builds>["current"];
        expect(buildRefusal(rerun, earlier, ["eidnara"])).toBe(
            `qualification ${rerun.id} runs on eval/w2b (${current.commit}) and its reference arms on eval/c8 (${reference.commit}); the build clone holds eval/w2 (${earlier.commit})`,
        );
    }
    expect(pairs[0][0].fresh_seeds).toBe(true);
    expect(pairs[0][0].seeds).toEqual([104, 105, 106]);
    expect(pairs[1][0].seeds).toEqual([610, 613]);
});

test("a build contrast needs two registered builds, a run arm, and a reference arm its build provides", () => {
    const S = loadPrereg("S");
    const W2S = loadQualification("W2S");
    const builds = W2S.builds as NonNullable<typeof W2S.builds>;
    const edit = (patch: (b: Record<string, unknown>) => void) => {
        const q = structuredClone(W2S) as unknown as Record<string, unknown>;
        patch(q.builds as Record<string, unknown>);
        return validateQualification(q, S);
    };
    // The arm contrasts take one arm per side, so only `builds.contrasts` can pair an arm with itself.
    const plain = structuredClone(W2S) as unknown as Record<string, unknown>;
    delete plain.builds;
    plain.contrasts = [["eidnara", "eidnara"]];
    expect(validateQualification(plain, S)).toEqual(["contrasts: duplicate entries"]);
    expect(edit((b) => (b.current = { label: "eval/w2", commit: "0".repeat(40) }))).toEqual([
        `builds.current: ${"0".repeat(40)} is not an audited build`,
    ]);
    const short = builds.current.commit.slice(0, 9);
    expect(edit((b) => (b.current = { label: "eval/w2", commit: short }))[0]).toMatch(
        /^builds\.current\.commit: expected a full commit hash/,
    );
    expect(edit((b) => (b.reference = { ...builds.reference, label: "eval/w2" }))).toEqual([
        `builds.reference: ${builds.reference.commit} is the audited build eval/c8, not eval/w2`,
    ]);
    expect(edit((b) => (b.reference = builds.current))).toEqual([
        "builds.reference: names the current build",
    ]);
    expect(edit((b) => (b.contrasts = [["eidnara-search", "eidnara"]]))).toEqual([
        "builds.contrasts[0]: eidnara-search is not a run arm",
    ]);
    // The reference side launches under the seed's registered order, so it is a run arm too.
    expect(edit((b) => (b.contrasts = [["eidnara", "eidnara-search"]]))).toEqual([
        "builds.contrasts[0]: eidnara-search is not a run arm",
    ]);
    expect(edit((b) => (b.contrasts = [["eidnara", "nope"]]))).toEqual([
        "builds.contrasts[0]: nope is not a run arm",
    ]);
    expect(edit((b) => (b.contrasts = [["host", "eidnara"]]))).toEqual([
        "builds.contrasts[0]: host runs no Eidnara build",
    ]);
    expect(edit((b) => (b.contrasts = [["eidnara", "eidnara", "host"]]))).toEqual([
        "builds.contrasts[0]: expected a [treatment, reference] pair",
    ]);
    // The c8 build registers the legacy fixture alone, so it cannot carry the fused arm.
    const fused = edit((b) => (b.contrasts = [["eidnara-hybrid", "eidnara-hybrid"]]));
    expect(fused).toHaveLength(1);
    expect(fused[0]).toMatch(
        /^builds\.contrasts\[0\]: eidnara-hybrid \(production-hybrid\) runs direct-host-fixture-fused, which the audited build eval\/c8 /,
    );
    // A run arm is read against the registration's current build, so the fused arm is refused
    // when the current build is the one without the fused fixture.
    const swapped = edit((b) => {
        b.current = builds.reference;
        b.reference = builds.current;
    });
    expect(swapped.some((e) => /^arms\.run: eidnara-hybrid .* eval\/c8 /.test(e))).toBe(true);
});

test("a run binds the registration's current build, or its reference build for reference arms alone", () => {
    const W2S = loadQualification("W2S");
    const { current, reference } = W2S.builds as NonNullable<typeof W2S.builds>;
    expect(buildRefusal(W2S, current, ["host", "eidnara", "eidnara-hybrid"])).toBeNull();
    expect(buildRefusal(W2S, reference, ["eidnara"])).toBeNull();
    // A host-only run starts no daemon and binds no build.
    expect(buildRefusal(W2S, null, ["host"])).toBeNull();
    expect(buildRefusal(W2S, reference, ["eidnara", "eidnara-hybrid"])).toBe(
        `qualification W2S runs eidnara on its reference build eval/c8 (${reference.commit}); eidnara-hybrid runs on eval/w2 (${current.commit})`,
    );
    const other = { label: "eval/c8h", commit: "837c3bab3".padEnd(40, "0") };
    expect(buildRefusal(W2S, other, ["eidnara"])).toBe(
        `qualification W2S runs on eval/w2 (${current.commit}) and its reference arms on eval/c8 (${reference.commit}); the build clone holds eval/c8h (${other.commit})`,
    );
    // A registration without the section accepts whichever audited build the clone binds.
    expect(buildRefusal(loadQualification("C8H"), reference, ["eidnara-hybrid"])).toBeNull();
});

test("a registration names its prompt-caching condition, and one that names none runs with it off", () => {
    expect(promptCachingOf(null)).toBe("off");
    expect(promptCachingOf(Q)).toBe("off");
    expect(edit((q) => (q.prompt_caching = "on"))).toEqual([]);
    expect(edit((q) => (q.prompt_caching = "off"))).toEqual([]);
    for (const value of ["1h", true, null]) {
        expect(edit((q) => (q.prompt_caching = value))).toEqual([
            "prompt_caching: expected one of off, on",
        ]);
    }
    // The condition is part of the registration a run binds by hash.
    const on = { ...structuredClone(Q), prompt_caching: "on" as const };
    expect(promptCachingOf(on)).toBe("on");
    expect(qualificationHash(on)).not.toBe(qualificationHash(Q));
});

test("the registrations before the caching condition keep their digests", () => {
    const digests: Record<string, string> = {
        C8: "c3762c53df8901401cbe5c990b773016cc97367d280645145628094a07723ff9",
        C8H: "fc1448b33d715e11794b91d6c1f5444a182817d534886d8e65f92c691f723d02",
        W2S: "c3a0a2df1e3bdcbfa4028e33c85253b5d0ac20a89d5a3260683f4fda444ee4f0",
        W2SH: "8802f2ac4cf0fdc3e558ff3fd3b76734db02ac671ec3f0cdfbde24b34fc263ad",
        W2S2: "c2621c571e56cdf27952c74a04d4a6bb9f8349d8f5044f183f5cb8378aafe01a",
        W2S2H: "1023e9ad1a5880850676d0e4302b8bbe2a5179f81ecaa70d661110aea4f45b36",
    };
    for (const [id, digest] of Object.entries(digests)) {
        const q = loadQualification(id);
        expect(qualificationHash(q)).toBe(digest);
        expect(promptCachingOf(q)).toBe("off");
    }
});

test("a registration names the stage-1 model of the memory reviewer as its one side model", () => {
    const haiku = "global.anthropic.claude-haiku-5-5";
    const opus = "global.anthropic.claude-opus-5-5";
    const named = (value: unknown, caching?: "on" | "off") =>
        edit((q) => {
            q.side_models = value;
            if (caching) q.prompt_caching = caching;
        });
    expect(sideModelsOf(null)).toBeNull();
    expect(sideModelsOf(Q)).toBeNull();
    for (const caching of [undefined, "off", "on"] as const) {
        expect(named({ memory_reviewer_stage1: haiku }, caching)).toEqual([]);
    }
    // The role is the one admitted key, and the section names it.
    expect(named({ memory_reviewer_stage1: haiku, memory_reviewer_stage2: opus })).toEqual([
        "side_models.memory_reviewer_stage2: unknown field",
    ]);
    expect(named({ history_summarizer: haiku })).toEqual([
        "side_models.memory_reviewer_stage1: missing",
        "side_models.history_summarizer: unknown field",
    ]);
    expect(named({})).toEqual(["side_models.memory_reviewer_stage1: missing"]);
    for (const shape of [[haiku], haiku, null]) {
        expect(named(shape)).toEqual(["side_models: expected an object"]);
    }
    // The id is the bare Bedrock model id a request path names.
    for (const id of ["", " ", `amazon-bedrock/${haiku}`, ` ${haiku}`, 5, null]) {
        expect(named({ memory_reviewer_stage1: id })).toEqual([
            "side_models.memory_reviewer_stage1: expected a Bedrock model id",
        ]);
    }
    // A caching-on run prices each call at its model's rates, so the table holds the side model's:
    // Haiku 5.5 through the global profile has rates of its own, and Opus 5.5 the default rates.
    expect(named({ memory_reviewer_stage1: opus }, "on")).toEqual([]);
    expect(named({ memory_reviewer_stage1: `${opus}-v1:0` }, "on")).toEqual([]);
    for (const other of [
        "us.anthropic.claude-haiku-5-5",
        "global.anthropic.claude-haiku-5-5-v1:0",
        "global.anthropic.claude-sonnet-5-5",
    ]) {
        expect(named({ memory_reviewer_stage1: other }, "on")).toEqual([
            `side_models.memory_reviewer_stage1: prompt caching on prices calls at v2-opus-5-5-global-2026-11, which holds no rates for ${other}`,
        ]);
        // The caching-off table holds one set of rates for every model.
        expect(named({ memory_reviewer_stage1: other }, "off")).toEqual([]);
    }
    // The side models are part of the registration a run binds by hash.
    const with_ = { ...structuredClone(Q), side_models: { memory_reviewer_stage1: haiku } };
    expect(sideModelsOf(with_)).toEqual({ memory_reviewer_stage1: haiku });
    expect(qualificationHash(with_)).not.toBe(qualificationHash(Q));
    const other = { ...structuredClone(Q), side_models: { memory_reviewer_stage1: opus } };
    expect(qualificationHash(other)).not.toBe(qualificationHash(with_));
});

test("the registrations before side models keep their digests and name none", () => {
    const digests: Record<string, string> = {
        Q: "389e84aeb4023b246a53743645d860c4c9becc27b81e43db2a8a84a443fbbdfc",
        H: "f27f3c8b780d4dee3e087b9d8395a96a01c67cfc947a9953ae7b5d793f981d65",
        C8: "c3762c53df8901401cbe5c990b773016cc97367d280645145628094a07723ff9",
        C8H: "fc1448b33d715e11794b91d6c1f5444a182817d534886d8e65f92c691f723d02",
        C8X: "ff9a09d3b24c8dbd2d2b53443de710a48fbc68dcf05f503b1e7248cf14f85453",
        C8XH: "cf75e20a0932aa20fe8d7464aa9caed898f64d80b8ff5efd6fe3d23d2df24ba4",
        W2S: "c3a0a2df1e3bdcbfa4028e33c85253b5d0ac20a89d5a3260683f4fda444ee4f0",
        W2SH: "8802f2ac4cf0fdc3e558ff3fd3b76734db02ac671ec3f0cdfbde24b34fc263ad",
        W2S2: "c2621c571e56cdf27952c74a04d4a6bb9f8349d8f5044f183f5cb8378aafe01a",
        W2S2H: "1023e9ad1a5880850676d0e4302b8bbe2a5179f81ecaa70d661110aea4f45b36",
        PCH: "979f64b178f860359067fa832260900969159a5fcaa3277135c68487f20fe147",
        W3S: "f1d08f08c641ff975eba36b9677c0bc220ac21d86dc1e80a622f9dcea11fea47",
        W3SH: "1d7d01b8efb46008ba8f2b832ac709ba387cb64f2626d72f440759db99de8b43",
        W3P: "c982f5d42ca732565b05707783e7c1199c0451d4f409bea3eaadaf18bb1e930d",
        W4S: "a1d70476c52db713110036025553181b88bc5af28b979cfd00a75bffce29c99e",
        W4SH: "f376dbfe9314ab576e9562a7949dc94c6a1988eac36efeb550dd12cca407f34b",
        W4P: "fe96e65a39ab0f2e11200f595bee56cbb96a07c7b792a5d7046df3b1ed4e7db7",
    };
    for (const [id, digest] of Object.entries(digests)) {
        const q = loadQualification(id);
        expect(qualificationHash(q)).toBe(digest);
        expect(sideModelsOf(q)).toBeNull();
    }
});

test("the W5 and WM registrations name the reviewer's stage-1 model, and every other registration names no side model", () => {
    const digests: Record<string, string> = {
        W5S: "deaa3f9ce91ca9e655de6953fa6b9c3c6293981c2c593629880c7e1723c36df9",
        W5SH: "4a6b613a64c37f88695ee0a531a3a4604f29ba2328e8d89d16e3a605a321c4e8",
        W5P: "c475c1e07c6cf33924061b0204f419f580f2b115cef900bc25acb2d19d5f36af",
        WM: "b7c829b9bfd1ba4d407a5a582b71a7c6370f8565e9184dff072d88486104efd3",
        WMH: "57cd02443e3a9184bd807e47acddf75df76ac3a282dfc6e004b24c037ab9e7a1",
        WMP: "52bfd1bd2bf98eacbafc30b260e5726c086c8412c40afd8c358be7c5b3926199",
        WMPH: "b7102e9cd342eec5f0559f32c450d94de386c9ba2e0ee31b7115f7ba1749f12f",
    };
    const stage1 = { memory_reviewer_stage1: "global.anthropic.claude-haiku-5-5" };
    for (const id of QUALIFICATIONS) {
        const q = loadQualification(id);
        if (id in digests) {
            expect(qualificationHash(q)).toBe(digests[id] as string);
            expect(sideModelsOf(q)).toEqual(stage1);
            // The side model is part of the digest: the registration without it hashes apart.
            const { side_models: _stage1, ...without } = q;
            expect(qualificationHash(without)).not.toBe(digests[id] as string);
        } else {
            expect(sideModelsOf(q)).toBeNull();
        }
    }
    expect(QUALIFICATIONS.filter((id) => id in digests)).toEqual([
        "W5S",
        "W5SH",
        "W5P",
        "WM",
        "WMH",
        "WMP",
        "WMPH",
    ]);
});

test("a registration names the bound on a fused arm's degraded search answers", () => {
    const w4s = loadQualification("W4S");
    const bounded = (value: unknown, patch: (q: Record<string, unknown>) => void = () => {}) => {
        const q = structuredClone(w4s) as unknown as Record<string, unknown>;
        q.search_fallback = value;
        patch(q);
        return validateQualification(q, S);
    };
    expect(bounded({ max_degraded_share: "0.1" })).toEqual([]);
    // The share is a canonical decimal inside (0, 1), read from its digits: a bound a double
    // rounds to an endpoint is told from the endpoint.
    expect(bounded({ max_degraded_share: "0.99999999999999999" })).toEqual([]);
    expect(bounded({ max_degraded_share: "0.00000000000000000000001" })).toEqual([]);
    for (const value of [0.1, "0", "1", "0.0", "0.10", "1.5", "-0.1", ".1", null]) {
        expect(bounded({ max_degraded_share: value })).toEqual([
            "search_fallback.max_degraded_share: expected a canonical decimal in (0, 1)",
        ]);
    }
    expect(bounded({})).toEqual(["search_fallback.max_degraded_share: missing"]);
    expect(bounded({ max_degraded_share: "0.1", reasons: ["no_lane"] })).toEqual([
        "search_fallback.reasons: unknown field",
    ]);
    // The bound reads a fused arm's answers, so a registration that names it runs one.
    const plain = (q: Record<string, unknown>) => {
        const arms = ["host", "eidnara"];
        q.arms = { run: arms, order_by_seed: w4s.seeds.map(() => arms) };
        q.contrasts = [["eidnara", "host"]];
        q.builds = {
            ...(q.builds as object),
            contrasts: [["eidnara", "eidnara"]],
        };
        (q.analysis as { cost_per_arm_seed_usd: object }).cost_per_arm_seed_usd = {
            host: 1,
            eidnara: 1,
        };
    };
    expect(bounded({ max_degraded_share: "0.1" }, plain)).toEqual([
        "search_fallback: expected a run arm that declares the fused route",
    ]);
    // The arm check reads search results from Pi's transcripts, so a bounded registration runs there.
    expect(bounded({ max_degraded_share: "0.1" }, (q) => (q.hosts = ["pi", "opencode"]))).toEqual([
        "search_fallback: the bound is read from Pi transcripts; hosts lists opencode",
    ]);
    // The bound is part of the registration a run binds by hash.
    const on = { ...structuredClone(w4s), search_fallback: { max_degraded_share: "0.1" } };
    expect(qualificationHash(on)).not.toBe(qualificationHash(w4s));
});

test("the registrations before the search-fallback bound keep their digests and name none", () => {
    const digests: Record<string, string> = {
        Q: "389e84aeb4023b246a53743645d860c4c9becc27b81e43db2a8a84a443fbbdfc",
        H: "f27f3c8b780d4dee3e087b9d8395a96a01c67cfc947a9953ae7b5d793f981d65",
        C8X: "ff9a09d3b24c8dbd2d2b53443de710a48fbc68dcf05f503b1e7248cf14f85453",
        C8XH: "cf75e20a0932aa20fe8d7464aa9caed898f64d80b8ff5efd6fe3d23d2df24ba4",
        PCH: "979f64b178f860359067fa832260900969159a5fcaa3277135c68487f20fe147",
        W3S: "f1d08f08c641ff975eba36b9677c0bc220ac21d86dc1e80a622f9dcea11fea47",
        W3SH: "1d7d01b8efb46008ba8f2b832ac709ba387cb64f2626d72f440759db99de8b43",
        W3P: "c982f5d42ca732565b05707783e7c1199c0451d4f409bea3eaadaf18bb1e930d",
        W4S: "a1d70476c52db713110036025553181b88bc5af28b979cfd00a75bffce29c99e",
        W4SH: "f376dbfe9314ab576e9562a7949dc94c6a1988eac36efeb550dd12cca407f34b",
        W4P: "fe96e65a39ab0f2e11200f595bee56cbb96a07c7b792a5d7046df3b1ed4e7db7",
        W5S: "deaa3f9ce91ca9e655de6953fa6b9c3c6293981c2c593629880c7e1723c36df9",
        W5SH: "4a6b613a64c37f88695ee0a531a3a4604f29ba2328e8d89d16e3a605a321c4e8",
        W5P: "c475c1e07c6cf33924061b0204f419f580f2b115cef900bc25acb2d19d5f36af",
    };
    for (const [id, digest] of Object.entries(digests)) {
        expect(qualificationHash(loadQualification(id))).toBe(digest);
    }
    for (const id of QUALIFICATIONS) {
        expect(loadQualification(id).search_fallback).toBeUndefined();
    }
});

test("PCH runs host and eidnara on C8H's held-out seed 605 with prompt caching on", () => {
    const pch = loadQualification("PCH");
    const c8h = loadQualification("C8H");
    expect(validateQualification(pch, loadPrereg("M"))).toEqual([]);
    expect(promptCachingOf(pch)).toBe("on");
    expect(pch.seeds).toEqual([605]);
    expect(c8h.seeds).toContain(605);
    expect(pch.arms.run).toEqual(["host", "eidnara"]);
    expect(pch.contrasts).toEqual([["eidnara", "host"]]);
    // The split and the controls decide a scenario's items, so seed 605 holds C8H's.
    expect([pch.tier, pch.corpus, pch.controls]).toEqual([c8h.tier, c8h.corpus, c8h.controls]);
    expect(pch.no_source_control).toBe("host");
});

test("W3S and W3SH retest the current build against the w2b build with prompt caching on", () => {
    const S = loadPrereg("S");
    const listed = (ids: string[]) => ids.flatMap((id) => loadQualification(id).seeds);
    const w3s = loadQualification("W3S");
    const w3sh = loadQualification("W3SH");
    for (const [retest, earlier] of [
        [w3s, loadQualification("W2S2")],
        [w3sh, loadQualification("W2S2H")],
    ] as const) {
        expect(validateQualification(retest, S)).toEqual([]);
        expect(promptCachingOf(retest)).toBe("on");
        expect(retest.corpus).toBe(earlier.corpus);
        expect(retest.arms.run).toEqual(earlier.arms.run);
        expect(retest.contrasts).toEqual(earlier.contrasts);
        expect(retest.controls).toEqual(earlier.controls);
        expect(retest.no_source_control).toBe(earlier.no_source_control);
        expect(retest.analysis?.harm_probes).toEqual(earlier.analysis?.harm_probes);
        expect(retest.arms.order_by_seed).toHaveLength(retest.seeds.length);
        // The current build is the treatment, and the build the earlier rerun treated is the reference.
        expect(retest.builds?.current).toEqual({
            label: "eval/w3-all",
            commit: auditedBuild("eval/w3-all")?.commit as string,
        });
        expect(retest.builds?.reference).toEqual(earlier.builds?.current);
        expect(retest.builds?.contrasts).toEqual(earlier.builds?.contrasts);
        expect(referenceBuildArms(retest)).toEqual(["eidnara"]);
        const { current, reference } = retest.builds as NonNullable<typeof retest.builds>;
        expect(buildRefusal(retest, current, ["host", "eidnara", "eidnara-hybrid"])).toBeNull();
        expect(buildRefusal(retest, reference, ["eidnara"])).toBeNull();
        expect(buildRefusal(retest, reference, ["eidnara-hybrid"])).not.toBeNull();
        // A seed the earlier rerun ran keeps its arm order.
        for (const [i, seed] of retest.seeds.entries()) {
            const at = earlier.seeds.indexOf(seed);
            if (at >= 0) {
                expect(retest.arms.order_by_seed[i]).toEqual(earlier.arms.order_by_seed[at]);
            }
        }
    }
    expect(w3s.fresh_seeds).toBe(true);
    expect(w3s.seeds).toEqual([104, 106, 107]);
    expect(w3sh.seeds).toEqual([613, 614]);
    // Each registration adds one seed that no earlier registration lists.
    const earlier = listed(["Q", "H", "C8", "C8H", "C8X", "C8XH", "W2S", "W2SH", "W2S2", "W2S2H"]);
    const used = [...S.seeds, ...earlier, ...(loadQualification("Q").holdout?.seeds ?? [])];
    expect(w3s.seeds.filter((s) => !used.includes(s))).toEqual([107]);
    expect(w3sh.seeds.filter((s) => !used.includes(s))).toEqual([614]);
});

test("W3P runs the retest's three arms on C8H's held-out seed 605 with prompt caching on", () => {
    const w3p = loadQualification("W3P");
    const pch = loadQualification("PCH");
    const w3s = loadQualification("W3S");
    expect(validateQualification(w3p, loadPrereg("M"))).toEqual([]);
    expect(promptCachingOf(w3p)).toBe("on");
    // The pilot's scenario: PCH's tier, split, seed, and control decide its items.
    expect([w3p.tier, w3p.corpus, w3p.seeds, w3p.controls]).toEqual([
        pch.tier,
        pch.corpus,
        pch.seeds,
        pch.controls,
    ]);
    expect(w3p.arms.run).toEqual(w3s.arms.run);
    expect(w3p.builds).toEqual(w3s.builds);
    expect(w3p.no_source_control).toBe("host");
});

test("W4S and W4SH retest the current build against the w2b build on two of W3's seeds and one fresh seed each", () => {
    const S = loadPrereg("S");
    const listed = (ids: readonly string[]) => ids.flatMap((id) => loadQualification(id).seeds);
    const w4s = loadQualification("W4S");
    const w4sh = loadQualification("W4SH");
    for (const [retest, earlier] of [
        [w4s, loadQualification("W3S")],
        [w4sh, loadQualification("W3SH")],
    ] as const) {
        expect(validateQualification(retest, S)).toEqual([]);
        expect(promptCachingOf(retest)).toBe("on");
        expect(retest.corpus).toBe(earlier.corpus);
        expect(retest.arms.run).toEqual(earlier.arms.run);
        expect(retest.contrasts).toEqual(earlier.contrasts);
        expect(retest.controls).toEqual(earlier.controls);
        expect(retest.no_source_control).toBe(earlier.no_source_control);
        expect(retest.analysis?.harm_probes).toEqual(earlier.analysis?.harm_probes);
        // The earlier campaign its contrasts are also read against is the W3 retest.
        expect(retest.analysis?.reference).toEqual({ campaign: "w2-s3", level: "seed" });
        expect(retest.arms.order_by_seed).toHaveLength(retest.seeds.length);
        // The current build is the treatment, and the reference stays the build W3 referred to.
        expect(retest.builds?.current).toEqual({
            label: "eval/w4",
            commit: auditedBuild("eval/w4")?.commit as string,
        });
        expect(retest.builds?.reference).toEqual(earlier.builds?.reference);
        expect(retest.builds?.contrasts).toEqual(earlier.builds?.contrasts);
        expect(referenceBuildArms(retest)).toEqual(["eidnara"]);
        const { current, reference } = retest.builds as NonNullable<typeof retest.builds>;
        expect(buildRefusal(retest, current, ["host", "eidnara", "eidnara-hybrid"])).toBeNull();
        expect(buildRefusal(retest, reference, ["eidnara"])).toBeNull();
        expect(buildRefusal(retest, reference, ["eidnara-hybrid"])).not.toBeNull();
        // A seed W3 ran keeps its arm order, and the orders of a registration differ by seed.
        for (const [i, seed] of retest.seeds.entries()) {
            const at = earlier.seeds.indexOf(seed);
            if (at >= 0) {
                expect(retest.arms.order_by_seed[i]).toEqual(earlier.arms.order_by_seed[at]);
            }
        }
        expect(new Set(retest.arms.order_by_seed.map((o) => o.join())).size).toBe(
            retest.seeds.length,
        );
    }
    expect(w4s.fresh_seeds).toBe(true);
    expect(w4s.seeds).toEqual([104, 107, 108]);
    expect(w4sh.seeds).toEqual([614, 615]);
    // Each registration adds one seed that no registration before W4S lists.
    const earlier = listed(QUALIFICATIONS.slice(0, QUALIFICATIONS.indexOf("W4S")));
    const used = [...S.seeds, ...earlier, ...(loadQualification("Q").holdout?.seeds ?? [])];
    expect(w4s.seeds.filter((s) => !used.includes(s))).toEqual([108]);
    expect(w4sh.seeds.filter((s) => !used.includes(s))).toEqual([615]);
});

test("W4P runs the retest's three arms on C8H's held-out seed 605 with prompt caching on", () => {
    const w4p = loadQualification("W4P");
    const w3p = loadQualification("W3P");
    const w4s = loadQualification("W4S");
    expect(validateQualification(w4p, loadPrereg("M"))).toEqual([]);
    expect(promptCachingOf(w4p)).toBe("on");
    // The pilot's scenario: W3P's tier, split, seed, and control decide its items.
    expect([w4p.tier, w4p.corpus, w4p.seeds, w4p.controls]).toEqual([
        w3p.tier,
        w3p.corpus,
        w3p.seeds,
        w3p.controls,
    ]);
    expect(w4p.arms).toEqual(w3p.arms);
    expect(w4p.contrasts).toEqual(w3p.contrasts);
    expect(w4p.builds).toEqual(w4s.builds);
    expect(w4p.no_source_control).toBe("host");
});

test("W5S and W5SH run the w9 build against main ea12bff2a with the reviewer arm, on W4's seeds and one fresh seed each", () => {
    const S = loadPrereg("S");
    const listed = (ids: readonly string[]) => ids.flatMap((id) => loadQualification(id).seeds);
    const w5s = loadQualification("W5S");
    const w5sh = loadQualification("W5SH");
    const arms = ["host", "eidnara", "eidnara-reviewer"];
    const w9 = auditedBuild("eval/w9");
    const main = auditedBuild("main-ea12bff2a");
    if (!w9 || !main) throw new Error("the w9 build and the main commit are registered");
    expect(w9.commit).toBe("4c293f1835960b8d60b55756933f196ecd12d007");
    expect(main.commit).toBe("ea12bff2adb028d942d3b339de6dc74b605ab1ab");
    for (const [retest, earlier] of [
        [w5s, loadQualification("W4S")],
        [w5sh, loadQualification("W4SH")],
    ] as const) {
        expect(validateQualification(retest, S)).toEqual([]);
        expect([retest.tier, retest.hosts, promptCachingOf(retest)]).toEqual(["S", ["pi"], "on"]);
        expect(retest.corpus).toBe(earlier.corpus);
        expect(retest.arms.run).toEqual(arms);
        expect(retest.contrasts).toEqual([
            ["eidnara", "host"],
            ["eidnara-reviewer", "eidnara"],
            ["eidnara-reviewer", "host"],
        ]);
        expect(retest.controls).toEqual(earlier.controls);
        expect(retest.no_source_control).toBe(earlier.no_source_control);
        expect(retest.analysis?.harm_probes).toEqual(earlier.analysis?.harm_probes);
        // The earlier campaign its contrasts are also read against is the W4 retest.
        expect(retest.analysis?.reference).toEqual({ campaign: "w2-s4", level: "seed" });
        // The w9 build is the treatment and the main commit the reference, which runs `eidnara`.
        expect(retest.builds).toEqual({
            current: { label: "eval/w9", commit: w9.commit },
            reference: { label: "main-ea12bff2a", commit: main.commit },
            contrasts: [["eidnara", "eidnara"]],
        });
        expect(referenceBuildArms(retest)).toEqual(["eidnara"]);
        expect(buildRefusal(retest, w9, arms)).toBeNull();
        expect(buildRefusal(retest, main, ["eidnara"])).toBeNull();
        expect(buildRefusal(retest, main, ["eidnara-reviewer"])).not.toBeNull();
        // The reviewer's stage-1 model is registered, and the search-fallback bound is absent.
        expect(retest.side_models).toEqual({
            memory_reviewer_stage1: "global.anthropic.claude-haiku-5-5",
        });
        expect(retest.search_fallback).toBeUndefined();
        // The registration without its side model is refused for the reviewer arm alone.
        const { side_models: _stage1, ...unnamed } = retest;
        expect(validateQualification(unnamed, S)).toEqual([
            "arms.run: eidnara-reviewer runs the memory reviewer, and side_models.memory_reviewer_stage1 names no stage-1 model",
        ]);
        // Every seed's order holds the three arms once, and the orders differ by seed.
        expect(retest.arms.order_by_seed).toHaveLength(retest.seeds.length);
        for (const order of retest.arms.order_by_seed) {
            expect([...order].sort()).toEqual([...arms].sort());
        }
        expect(new Set(retest.arms.order_by_seed.map((o) => o.join())).size).toBe(
            retest.seeds.length,
        );
    }
    expect(w5s.corpus).toBe("diagnosed");
    expect(w5s.fresh_seeds).toBe(true);
    expect(w5s.seeds).toEqual([104, 107, 109]);
    expect(w5sh.corpus).toBe("held-out");
    expect(w5sh.seeds).toEqual([614, 617]);
    // Each registration adds one seed that no registration before W5S lists.
    const earlier = listed(QUALIFICATIONS.slice(0, QUALIFICATIONS.indexOf("W5S")));
    const used = [...S.seeds, ...earlier, ...(loadQualification("Q").holdout?.seeds ?? [])];
    expect(w5s.seeds.filter((s) => !used.includes(s))).toEqual([109]);
    expect(w5sh.seeds.filter((s) => !used.includes(s))).toEqual([617]);
});

test("W5P runs W5S's arms, builds and side model on W4P's held-out seed 605", () => {
    const w5p = loadQualification("W5P");
    const w4p = loadQualification("W4P");
    const w5s = loadQualification("W5S");
    expect(validateQualification(w5p, loadPrereg("M"))).toEqual([]);
    expect(promptCachingOf(w5p)).toBe("on");
    // The pilot's scenario: W4P's tier, split, seed, and control decide its items.
    expect([w5p.tier, w5p.corpus, w5p.seeds, w5p.controls]).toEqual([
        w4p.tier,
        w4p.corpus,
        w4p.seeds,
        w4p.controls,
    ]);
    expect([w5p.tier, w5p.corpus, w5p.seeds]).toEqual(["M", "held-out", [605]]);
    expect(w5p.hosts).toEqual(["pi"]);
    expect(w5p.arms.run).toEqual(w5s.arms.run);
    expect(w5p.arms.order_by_seed).toEqual([["host", "eidnara", "eidnara-reviewer"]]);
    expect(w5p.contrasts).toEqual(w5s.contrasts);
    expect(w5p.builds).toEqual(w5s.builds);
    expect(w5p.side_models).toEqual(w5s.side_models);
    expect(w5p.search_fallback).toBeUndefined();
    expect(w5p.no_source_control).toBe("host");
});

test("WM and WMH run the wM build against the w2b build with the reviewer arm at tier M, and WMP and WMPH are their one-seed pilots", () => {
    const M = loadPrereg("M");
    const wm = loadQualification("WM");
    const wmh = loadQualification("WMH");
    const wmp = loadQualification("WMP");
    const wmph = loadQualification("WMPH");
    const w5s = loadQualification("W5S");
    const arms = ["host", "eidnara", "eidnara-reviewer"];
    const wM = auditedBuild("eval/wM");
    const w2b = auditedBuild("eval/w2b");
    const w9 = auditedBuild("eval/w9");
    if (!wM || !w2b || !w9) throw new Error("the wM, w2b, and w9 builds are registered");
    expect(wM.commit).toBe("26fa24760dd5544b037fc1515ef889e0e647e9be");
    expect(w2b.commit).toBe("ae1b673b77651ce8a3b95892fe27f90d9287d869");
    for (const q of [wm, wmh, wmp, wmph]) {
        expect([q.id, validateQualification(q, M)]).toEqual([q.id, []]);
        expect([q.tier, q.revision, q.hosts, promptCachingOf(q)]).toEqual(["M", 1, ["pi"], "on"]);
        expect(q.tier_preregistration_sha256).toBe(preregistrationHash(M));
        // W5S's arms, contrasts, control, and no-source control, on the plain search route.
        expect(q.arms.run).toEqual(arms);
        expect(q.contrasts).toEqual(w5s.contrasts);
        expect(q.controls).toEqual(w5s.controls);
        expect(q.no_source_control).toBe("host");
        expect(q.search_fallback).toBeUndefined();
        expect(q.side_models).toEqual({
            memory_reviewer_stage1: "global.anthropic.claude-haiku-5-5",
        });
        // The wM build is the treatment and the w2b build the reference, which runs `eidnara`.
        expect(q.builds).toEqual({
            current: { label: "eval/wM", commit: wM.commit },
            reference: { label: "eval/w2b", commit: w2b.commit },
            contrasts: [["eidnara", "eidnara"]],
        });
        expect(referenceBuildArms(q)).toEqual(["eidnara"]);
        expect(buildRefusal(q, wM, arms)).toBeNull();
        expect(buildRefusal(q, wM, ["eidnara"])).toBeNull();
        expect(buildRefusal(q, w2b, ["eidnara"])).toBeNull();
        // The reference build runs the eidnara arm alone, and any other audited build is outside the pair.
        expect(buildRefusal(q, w2b, ["eidnara-reviewer"])).toBe(
            `qualification ${q.id} runs eidnara on its reference build eval/w2b (${w2b.commit}); eidnara-reviewer runs on eval/wM (${wM.commit})`,
        );
        expect(buildRefusal(q, w2b, ["host", "eidnara"])).not.toBeNull();
        expect(buildRefusal(q, w9, ["eidnara"])).toBe(
            `qualification ${q.id} runs on eval/wM (${wM.commit}) and its reference arms on eval/w2b (${w2b.commit}); the build clone holds eval/w9 (${w9.commit})`,
        );
        // The registration without its side model is refused for the reviewer arm alone.
        const { side_models: _stage1, ...unnamed } = q;
        expect(validateQualification(unnamed, M)).toEqual([
            "arms.run: eidnara-reviewer runs the memory reviewer, and side_models.memory_reviewer_stage1 names no stage-1 model",
        ]);
        // A reference that lacks the reviewer host cannot stand in for the current build.
        const swapped = {
            ...q,
            builds: { ...q.builds, current: q.builds?.reference, reference: q.builds?.current },
        };
        expect(
            validateQualification(swapped, M).some((e) => /needs memory_review=true/.test(e)),
        ).toBe(true);
        // Every seed's order holds the three arms once, and the orders differ by seed.
        expect(q.arms.order_by_seed).toHaveLength(q.seeds.length);
        for (const order of q.arms.order_by_seed) {
            expect([...order].sort()).toEqual([...arms].sort());
        }
        expect(new Set(q.arms.order_by_seed.map((o) => o.join())).size).toBe(q.seeds.length);
        // Every seed lies outside the tier's own, which compile from the diagnosed split.
        expect(q.seeds.filter((seed) => M.seeds.includes(seed))).toEqual([]);
    }
    expect([wm.corpus, wm.fresh_seeds, wm.seeds]).toEqual([
        "diagnosed",
        true,
        [213, 214, 215, 216],
    ]);
    expect([wmh.corpus, wmh.fresh_seeds, wmh.seeds]).toEqual(["held-out", undefined, [612, 616]]);
    expect([wmp.corpus, wmp.fresh_seeds, wmp.seeds]).toEqual(["diagnosed", true, [204]]);
    expect([wmph.corpus, wmph.fresh_seeds, wmph.seeds]).toEqual(["held-out", undefined, [605]]);
    // The campaign's replicate: a second `eidnara` run on the two lowest diagnosed seeds.
    expect(wm.replicates).toEqual({ seeds: [213, 214], arms: ["eidnara"] });
    expect(wm.replicates?.seeds).toEqual([...wm.seeds].sort((a, b) => a - b).slice(0, 2));
    for (const q of [wmh, wmp, wmph]) expect(q.replicates).toBeUndefined();
    // The analysis plan: the run as the unit, W5S's harm probes, and a cost for each run arm.
    expect(wm.analysis).toEqual({
        unit: "run",
        reference: { campaign: "w2-s5", level: "seed" },
        harm_probes: w5s.analysis?.harm_probes as string[],
        budget_usd: { low: 12000, high: 45000 },
        cost_per_arm_seed_usd: { host: 700, eidnara: 1300, "eidnara-reviewer": 1500 },
    });
    expect(wmh.analysis).toEqual({
        ...wm.analysis,
        budget_usd: { low: 3000, high: 12000 },
        cost_per_arm_seed_usd: { host: 350, eidnara: 650, "eidnara-reviewer": 750 },
    } as typeof wmh.analysis);
    expect(wm.analysis?.harm_probes).toEqual(["P2", "P5", "P9", "P10", "P11", "P8-twin"]);
    expect([wmp.analysis, wmph.analysis]).toEqual([undefined, undefined]);
    // No registration before WM lists a campaign seed; the pilots take a c8 seed each.
    const earlier = QUALIFICATIONS.slice(0, QUALIFICATIONS.indexOf("WM")).flatMap((id) => {
        const q = loadQualification(id);
        return [...q.seeds, ...(q.holdout?.seeds ?? [])];
    });
    expect([...wm.seeds, ...wmh.seeds].filter((seed) => earlier.includes(seed))).toEqual([]);
    expect(loadQualification("C8").seeds).toContain(204);
    expect(loadQualification("C8H").seeds).toContain(605);
    // The pilots hold their campaign's arms, builds, and side model on one seed.
    for (const [pilot, campaign] of [
        [wmp, wm],
        [wmph, wmh],
    ] as const) {
        expect(pilot.arms.run).toEqual(campaign.arms.run);
        expect(pilot.arms.order_by_seed).toEqual([arms]);
        expect([pilot.corpus, pilot.builds, pilot.side_models]).toEqual([
            campaign.corpus,
            campaign.builds,
            campaign.side_models,
        ]);
    }
});

test("the w2b build runs the eidnara arm as the WM reference with its own capability table", () => {
    const w2b = auditedBuild("eval/w2b");
    if (!w2b) throw new Error("the w2b build is registered");
    // The reference arm needs nothing the w2b fixture lacks, and the reviewer arm cannot run there.
    expect(capabilityGaps("eidnara", w2b)).toEqual([]);
    expect(capabilityGaps("eidnara-reviewer", w2b)).toHaveLength(2);
    const fixture = w2b.variants["direct-host-fixture"];
    if (!fixture) throw new Error("the w2b build registers the legacy fixture");
    // What the run's evidence checks hold that build to: no closing sentence, no named files, no
    // lifetime classes, no current-work element, no reviewer, none of the wM behaviours, and a
    // background call that carries Pi's two cache points, which the proxy leaves as they are.
    expect(capabilitiesOf(fixture)).toMatchObject({
        search: "legacy-scan",
        side_calls: "proxy",
        source_capture: true,
        user_statement_delivery: true,
        contested_statements: true,
        statement_lineage: "per-message",
        statement_lifetime: false,
        current_work_delivery: false,
        block_closing_sentence: false,
        named_files: false,
        replaced_observation_date: false,
        failed_command_records: false,
        memory_review: false,
        memory_reviewer: false,
        search_tip_read_while_lagging: false,
        review_selection_by_delivery: false,
        background_cache_points: "system-and-message",
    });
    // W3S and W4S registered the same reference with prompt caching on, so the pair is one S3 and S4 ran.
    for (const id of ["W3S", "W4S"]) {
        const earlier = loadQualification(id);
        expect([promptCachingOf(earlier), earlier.builds?.reference]).toEqual([
            "on",
            { label: "eval/w2b", commit: w2b.commit },
        ]);
    }
});

test("a reviewer arm is contrasted with the eidnara arm beside a build contrast, and needs a registered stage-1 model", () => {
    // The W4 retest with the reviewer arm in the hybrid arm's place, on the w9 build against main.
    const renamed = JSON.parse(
        JSON.stringify(loadQualification("W4S")).replaceAll("eidnara-hybrid", "eidnara-reviewer"),
    ) as Record<string, unknown>;
    const w9 = auditedBuild("eval/w9");
    const main = auditedBuild("main-ea12bff2a");
    if (!w9 || !main) throw new Error("the w9 build and the main commit are registered");
    const builds = (current: typeof w9, reference: typeof w9) => ({
        current: { label: current.label, commit: current.commit },
        reference: { label: reference.label, commit: reference.commit },
        contrasts: [["eidnara", "eidnara"]],
    });
    renamed.builds = builds(w9, main);
    expect(renamed.contrasts).toEqual([
        ["eidnara", "host"],
        ["eidnara-reviewer", "eidnara"],
        ["eidnara-reviewer", "host"],
    ]);
    // Every arm contrast and the build contrast stand; the one refusal is the missing stage-1 model.
    const missing =
        "arms.run: eidnara-reviewer runs the memory reviewer, and side_models.memory_reviewer_stage1 names no stage-1 model";
    expect(validateQualification(renamed, S)).toEqual([missing]);
    // A registration whose arms all leave the switch off needs none.
    expect(validateQualification(loadQualification("W4S"), S)).toEqual([]);
    // On a current build whose fixture has no reviewer host the arm is refused for its gaps too.
    const onMain = { ...renamed, builds: builds(main, auditedBuild("eval/w4") as typeof w9) };
    const refused = validateQualification(onMain, S);
    expect(refused).toHaveLength(3);
    expect(refused[0]).toMatch(
        /^arms\.run: eidnara-reviewer \(fallback-search\) needs memory_reviewer=true/,
    );
    expect(refused[1]).toMatch(
        /^arms\.run: eidnara-reviewer \(fallback-search\) needs memory_review=true/,
    );
    expect(refused[2]).toBe(missing);
    // The reviewer arm runs on the current build alone: the reference build runs the eidnara arm.
    const retest = renamed as unknown as ReturnType<typeof loadQualification>;
    expect(referenceBuildArms(retest)).toEqual(["eidnara"]);
    expect(buildRefusal(retest, w9, ["host", "eidnara", "eidnara-reviewer"])).toBeNull();
    expect(buildRefusal(retest, main, ["eidnara"])).toBeNull();
    expect(buildRefusal(retest, main, ["eidnara-reviewer"])).not.toBeNull();
});

const RSW_MEM1 = ["RMS", "RMSH", "RMM", "RMMH", "RMP", "RMPH"] as const;

test("the rsw-mem1 registrations keep their registered content at every revision, on seeds no earlier registration lists", () => {
    // Each digest is the registration's at revision 1, which names no build. A later revision
    // binds a campaign's two builds (`bindBuilds`) and holds every other value as registered.
    const digests: Record<(typeof RSW_MEM1)[number], string> = {
        RMS: "2efb560cd6b595c0067850be1e617ee3013271e8a24cd392eaf59d227eb2b9f2",
        RMSH: "0c4592c780c7bb07e257a230e5cdc66ed2a3398de4258cb5613bd6556fc7230c",
        RMM: "545d1faa17b18fedd4c9b9cf40f9d0f7c9c4bdecb5ae0d68f20d2fae5ba193e3",
        RMMH: "7e45cf5d0a6d2743e1e7763d778873d38161dfa72448acd819fbae22c4214cf1",
        RMP: "25eb927c0ea3c3c3aa0dd0ed0618f82e16023b40f5b370b78c92cb675423663d",
        RMPH: "3a4c542c0f21d59e4eff238c20dabac6fd1a55aa1b9797c5d33084e9732749f6",
    };
    const seeds: number[] = [];
    for (const id of RSW_MEM1) {
        const { builds, ...registered } = loadQualification(id);
        expect(qualificationHash({ ...registered, revision: 1 })).toBe(digests[id]);
        expect(builds?.reference.label ?? "eval/w15").toBe("eval/w15");
        seeds.push(...registered.seeds, ...(registered.holdout?.seeds ?? []));
    }
    expect(seeds).toHaveLength(13);
    expect(new Set(seeds).size).toBe(13);
    const earlier = QUALIFICATIONS.slice(0, QUALIFICATIONS.indexOf("RMS")).flatMap((id) => {
        const q = loadQualification(id);
        return [...q.seeds, ...(q.holdout?.seeds ?? [])];
    });
    expect(seeds.filter((seed) => earlier.includes(seed))).toEqual([]);
});

test("a revision that binds a campaign's builds runs the eidnara arm on the candidate and against itself on eval/w15, and refuses a third build", () => {
    const ref = (label: string) => {
        const build = auditedBuild(label);
        if (!build) throw new Error(`${label} names no audited build`);
        return { label: build.label, commit: build.commit };
    };
    // `eval/w9` stands for a campaign's candidate: an audited build other than the reference.
    const [candidate, w15, third] = [ref("eval/w9"), ref("eval/w15"), ref("eval/wM")];
    for (const id of RSW_MEM1) {
        const q = loadQualification(id);
        const tier = loadPrereg(q.tier);
        const bound = bindBuilds(q, candidate, w15, q.builds !== undefined);
        expect(() => bindBuilds(bound, third, w15)).toThrow(
            `qualification ${id} revision ${bound.revision} names the builds eval/w9 and eval/w15; a second bind starts a new campaign (--new-campaign)`,
        );
        expect(bindBuilds(bound, third, w15, true)).toMatchObject({
            revision: bound.revision + 1,
            builds: { current: third, reference: w15 },
        });
        expect(validateQualification(bound, tier)).toEqual([]);
        expect(bound.revision).toBe(q.revision + 1);
        expect(bound.builds).toEqual({
            current: candidate,
            reference: w15,
            contrasts: [["eidnara", "eidnara"]],
        });
        expect(qualificationHash(bound)).not.toBe(qualificationHash(q));
        expect({ ...bound, revision: q.revision, builds: q.builds } as typeof q).toEqual(q);
        // A revision that names no build admits the `host` run and refuses a daemon arm.
        const { builds: _, ...unbound } = bound;
        expect(buildRefusal(unbound, null, ["host"])).toBeNull();
        expect(buildRefusal(unbound, w15, ["eidnara"])).toBe(
            `qualification ${id} revision ${bound.revision} names no build; freeze a build revision (scripts/bind-builds.ts) before a run with a daemon arm`,
        );
        // A seed is three runs: `host`, which binds no build, and `eidnara` on each build.
        expect(buildRefusal(bound, null, ["host"])).toBeNull();
        expect(buildRefusal(bound, candidate, ["eidnara"])).toBeNull();
        expect(buildRefusal(bound, w15, ["eidnara"])).toBeNull();
        expect(buildRefusal(bound, third, ["eidnara"])).toBe(
            `qualification ${id} runs on eval/w9 (${candidate.commit}) and its reference arms on eval/w15 (${w15.commit}); the build clone holds eval/wM (${third.commit})`,
        );
        // A candidate enters `AUDITED_BUILDS` before a revision can name it.
        const unaudited = { label: "rsw-mem1/half", commit: "1".repeat(40) };
        expect(validateQualification(bindBuilds(q, unaudited, w15, true), tier)).toEqual([
            `builds.current: ${unaudited.commit} is not an audited build`,
        ]);
        expect(validateQualification(bindBuilds(q, w15, w15, true), tier)).toEqual([
            "builds.reference: names the current build",
        ]);
    }
});
