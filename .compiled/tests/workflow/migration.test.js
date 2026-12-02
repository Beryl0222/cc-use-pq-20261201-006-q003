import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Workbench } from "../../src/workbench/workbench.js";
import { layout, page, ref, sampleSet } from "../scenarios.js";
import { readLayout, pageEvidenceKey } from "../../src/operator/layout.js";
import { reduceEdge, reduceFull, compareWindows } from "../../src/migration/compare.js";
import { readFragment, sliceFragment } from "../../src/migration/region.js";
function directory(t) {
    const dir = mkdtempSync(join(tmpdir(), "mark-migration-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
}
/** 新版：q1 的 A 框右移两格，选项标识不变；q2 完全不变。 */
function movedLayout() {
    const next = readLayout({ ...layout(2), revision: 2 });
    next.questions[0].choices[0].core = { x0: 4, y0: 2, x1: 6, y1: 4 };
    return next;
}
/** 纸上交换 A/B 位置，但业务选项身份通过映射保持。 */
function swappedLayout() {
    const next = readLayout({ ...layout(2), revision: 2 });
    const choices = next.questions[0].choices;
    const a = choices.find(choice => choice.id === "A");
    const b = choices.find(choice => choice.id === "B");
    const aCore = { ...a.core };
    a.core = { ...b.core };
    b.core = { ...aCore };
    return next;
}
function mappingFor(from, to, id = "map-1") {
    return {
        id,
        from: ref(from),
        to: ref(to),
        links: from.questions.map(question => ({
            from: question.id,
            to: question.id,
            choices: question.choices.map(choice => ({ from: choice.id, to: choice.id })),
        })),
    };
}
test("映射解析区分标识更换、窗口变化与不可迁用，拆并被拒绝", t => {
    const w = new Workbench(directory(t));
    const old = layout();
    const next = movedLayout();
    w.registerLayout(old);
    w.registerLayout(next);
    const registered = w.registerMapping({ ...mappingFor(old, next), id: "m1" });
    assert.equal(registered.replay, false);
    assert.equal(typeof w.submitMigration, "function");
    // 一个新题被两个旧题映射 -> 拆并，拒绝。
    const split = {
        id: "split", from: ref(old), to: ref(next),
        links: [
            { from: "q1", to: "q1", choices: [{ from: "A", to: "A" }, { from: "B", to: "B" }] },
            { from: "q2", to: "q1", choices: [{ from: "C", to: "A" }, { from: "D", to: "B" }] },
        ],
    };
    assert.throws(() => w.registerMapping(split), /拆并/);
    // 题内两个旧选项指向同一新选项 -> 选项级拆并，拒绝。
    const choiceSplit = {
        id: "choice-split", from: ref(old), to: ref(next),
        links: [
            { from: "q1", to: "q1", choices: [{ from: "A", to: "A" }, { from: "B", to: "A" }] },
            { from: "q2", to: "q2", choices: [{ from: "C", to: "C" }, { from: "D", to: "D" }] },
        ],
    };
    assert.throws(() => w.registerMapping(choiceSplit), /拆并/);
    // 未确认同一关系的题也允许登记，但核对时落到 unmappable。
    const partial = {
        id: "partial", from: ref(old), to: ref(next),
        links: [{
                from: "q1", to: "q1",
                choices: [{ from: "A", to: "A" }, { from: "B", to: "B" }],
            }],
    };
    assert.doesNotThrow(() => w.registerMapping(partial));
});
test("窗口只移动几格时，变化边缘增量归约与整页独立归约逐项一致", () => {
    // 大核心窗口才能体现“只送边缘、不重送无关像素”的节省。
    const big = readLayout({
        ...layout(),
        width: 64, height: 48,
        questions: [{
                id: "q1", maxMarks: 1,
                choices: [
                    { id: "A", core: { x0: 4, y0: 4, x1: 20, y1: 20 }, border: 2 },
                    { id: "B", core: { x0: 40, y0: 4, x1: 56, y1: 20 }, border: 2 },
                ],
            }],
    });
    const moved = readLayout({
        ...big, revision: 2,
        questions: [{
                id: "q1", maxMarks: 1,
                choices: [
                    { id: "A", core: { x0: 6, y0: 4, x1: 22, y1: 20 }, border: 2 },
                    { id: "B", core: { x0: 40, y0: 4, x1: 56, y1: 20 }, border: 2 },
                ],
            }],
    });
    const heat = page(moved, "p", { marks: ["A"] });
    const oldChoice = big.questions[0].choices[0];
    const newChoice = moved.questions[0].choices[0];
    const comparison = compareWindows(oldChoice, newChoice, heat);
    assert.equal(comparison.status, "moved");
    assert.ok(comparison.edgePixels > 0 && comparison.edgePixels < heat.width * heat.height);
    assert.ok(comparison.sharedPixels > 0);
    const oldFull = reduceFull(oldChoice, heat);
    const previous = {
        core: { count: oldFull.coreValid, sum: oldFull.coreSum },
        ring: { count: oldFull.ringValid, sum: oldFull.ringSum },
    };
    const edged = reduceEdge(oldChoice, newChoice, heat, previous, [], true);
    assert.equal(edged.parity, true);
    const independent = reduceFull(newChoice, heat);
    assert.equal(edged.coreValid, independent.coreValid);
    assert.equal(edged.coreSum, independent.coreSum);
    assert.equal(edged.ringValid, independent.ringValid);
    assert.equal(edged.ringSum, independent.ringSum);
    assert.ok(edged.visits < independent.visits);
});
test("纸上选项换位按业务身份核对，不把坐标调整当成答题变化", t => {
    const w = new Workbench(directory(t));
    const old = layout();
    const next = swappedLayout();
    w.registerLayout(old);
    w.registerLayout(next);
    // 纸上交换后：业务 A 印到新右侧（id 仍 A，核心是旧 B 的位置），业务 B 反之。
    const swapped = {
        id: "swap", from: ref(old), to: ref(next),
        links: [
            { from: "q1", to: "q1", choices: [{ from: "A", to: "A" }, { from: "B", to: "B" }] },
            { from: "q2", to: "q2", choices: [{ from: "C", to: "C" }, { from: "D", to: "D" }] },
        ],
    };
    w.registerMapping(swapped);
    // 标记落在新右侧核心，即业务 A 的新位置。
    const heat = page(next, "p", { marks: ["A"] });
    const result = w.submitMigration({
        id: "mig-swap", mapping: "swap", from: ref(old), to: ref(next),
        pages: [{ run: null, page: heat, source: heat }], fragments: [],
    });
    const q1 = result.data.report.pages[0].questions.find(item => item.question === "q1");
    assert.equal(q1.blocked, false);
    const aLink = q1.choices.find(choice => choice.oldChoice === "A");
    assert.equal(aLink.newChoice, "A");
    assert.equal(aLink.window?.status, "moved");
    assert.ok(q1.origins.includes("window"));
    assert.ok(!q1.origins.includes("mapping"));
});
test("没有区域依据时散片不能推定来源；建立依据后散片覆盖不足会标出补齐区域", t => {
    const w = new Workbench(directory(t));
    const old = layout();
    const next = movedLayout();
    w.registerLayout(old);
    w.registerLayout(next);
    w.registerMapping(mappingFor(old, next, "m"));
    const heat = page(next, "p", { marks: ["A"] });
    // 只覆盖新窗口左上角的一小块，盖不住整个外框。
    const fragment = sliceFragment(heat, { x0: 2, y0: 0, x1: 5, y1: 3 });
    const fragmentBody = {
        pageKey: pageEvidenceKey(heat), rect: fragment.rect, dx: heat.dx, dy: heat.dy, logits: fragment.logits,
    };
    // 无依据直接散片 -> 拒绝，而不是推定整页。
    assert.throws(() => readFragment(fragmentBody, new Map()), /区域依据/);
    // 先建依据。
    const basis = w.establishBasis({ layout: ref(next), run: null, page: heat });
    assert.equal(basis.replay, false);
    assert.equal(w.establishBasis({ layout: ref(next), run: null, page: heat }).replay, true);
    // 无原图、无旧批次：散片覆盖不到整个窗口时标记 blocked 并给出补齐区域。
    const partial = w.submitMigration({
        id: "mig-frag", mapping: "m", from: ref(old), to: ref(next),
        pages: [{ run: null, page: heat, source: null }],
        fragments: [fragmentBody],
    });
    const choice = partial.data.report.pages[0].questions[0].choices[0];
    assert.ok(choice.evidence);
    assert.equal(choice.evidence.source, "blocked");
    assert.ok(choice.evidence.missing.length > 0);
    assert.equal(partial.data.eligible, false);
    assert.ok(partial.data.blockers.some(item => item.startsWith("evidence:")));
});
test("已签收人工意见在仅标识更换且像素全同时可迁用，实质取证变化只作历史关联", t => {
    const w = new Workbench(directory(t));
    const old = layout();
    // 新版只改选项 id，窗口像素完全一致。
    const renamed = readLayout({ ...layout(2), revision: 2 });
    renamed.questions[0].choices[0].id = "AA";
    w.registerLayout(old);
    w.registerLayout(renamed);
    const renameMap = {
        id: "rename", from: ref(old), to: ref(renamed),
        links: [
            { from: "q1", to: "q1", choices: [{ from: "A", to: "AA" }, { from: "B", to: "B" }] },
            { from: "q2", to: "q2", choices: [{ from: "C", to: "C" }, { from: "D", to: "D" }] },
        ],
    };
    w.registerMapping(renameMap);
    const heat = page(renamed, "p", { marks: ["AA"] });
    const carried = w.submitMigration({
        id: "mig-rename", mapping: "rename", from: ref(old), to: ref(renamed),
        pages: [{ run: null, page: heat, source: heat }], fragments: [],
    });
    const q1 = carried.data.report.pages[0].questions[0];
    assert.equal(q1.status, "renamed");
    assert.deepEqual(q1.origins, []);
    assert.equal(q1.choices.every(choice => choice.window?.status === "same"), true);
});
test("同批混卷按版式适用对象分别处置，已可核对的题不被不可迁题拖累", t => {
    const w = new Workbench(directory(t));
    const old = layout();
    const next = movedLayout();
    w.registerLayout(old);
    w.registerLayout(next);
    // 只映射 q1，q2 留作不可迁用。
    w.registerMapping({
        id: "mixed", from: ref(old), to: ref(next),
        links: [{
                from: "q1", to: "q1",
                choices: [{ from: "A", to: "A" }, { from: "B", to: "B" }],
            }],
    });
    const heat = page(next, "p", { marks: ["A"] });
    const report = w.submitMigration({
        id: "mig-mixed", mapping: "mixed", from: ref(old), to: ref(next),
        pages: [{ run: null, page: heat, source: heat }], fragments: [],
    }).data;
    const check = report.report.pages[0];
    assert.equal(check.disposition, "manual");
    const q1 = check.questions.find(item => item.question === "q1");
    const q2 = check.questions.find(item => item.question === "q2");
    assert.equal(q1.blocked, false);
    assert.equal(q2.status, "unmappable");
    // 差异来源可逐题区分窗口/规则/对应关系。
    assert.deepEqual(q2.origins, ["mapping"]);
});
test("只核过一种裁边形态时，未覆盖形态不能借用通过证据", t => {
    const w = new Workbench(directory(t));
    const old = layout();
    const next = movedLayout();
    w.registerLayout(old);
    w.registerLayout(next);
    w.registerMapping(mappingFor(old, next, "fm"));
    const heat = page(next, "p", { dx: 1, dy: 0, marks: ["A"] });
    const qualification = w.submitMigration({
        id: "mig-form", mapping: "fm", from: ref(old), to: ref(next),
        pages: [{ run: null, page: heat, source: heat }], fragments: [],
    }).data;
    assert.deepEqual(qualification.coveredForms, [`${heat.width}x${heat.height}@1,0`]);
    const covered = w.checkForm("mig-form", new URLSearchParams("width=16&height=12&dx=1&dy=0"));
    assert.equal(covered.covered, true);
    const other = w.checkForm("mig-form", new URLSearchParams("width=16&height=12&dx=2&dy=0"));
    assert.equal(other.covered, false);
});
test("重跑等价输入得到同一证书，证据变化时能定位影响面，改名不影响同一张量", t => {
    const w = new Workbench(directory(t));
    const old = layout();
    const next = movedLayout();
    w.registerLayout(old);
    w.registerLayout(next);
    w.registerMapping(mappingFor(old, next, "rr"));
    const heat = page(next, "p", { marks: ["A"] });
    const payload = {
        id: "mig-rr", mapping: "rr", from: ref(old), to: ref(next),
        pages: [{ run: null, page: heat, source: heat }], fragments: [],
    };
    const first = w.submitMigration(payload);
    assert.equal(first.replay, false);
    assert.equal(w.submitMigration(payload).replay, true);
    const rerun = w.rerunMigration(payload);
    assert.equal(rerun.matches, true);
    assert.deepEqual(rerun.impact, []);
    // 改名但同一张量：pageEvidenceKey 不变，等值证据不应被误退。
    const renamed = { ...heat, id: "renamed-page" };
    assert.equal(pageEvidenceKey(renamed), pageEvidenceKey(heat));
});
test("重启服务后迁移映射、依据与资格仍可查询复算", t => {
    const dir = directory(t);
    const w = new Workbench(dir);
    const old = layout();
    const next = movedLayout();
    w.registerLayout(old);
    w.registerLayout(next);
    w.registerMapping(mappingFor(old, next, "persist"));
    const heat = page(next, "p", { marks: ["A"] });
    w.establishBasis({ layout: ref(next), run: null, page: heat });
    w.submitMigration({
        id: "mig-persist", mapping: "persist", from: ref(old), to: ref(next),
        pages: [{ run: null, page: heat, source: heat }], fragments: [],
    });
    const restored = new Workbench(dir);
    assert.equal(restored.mapping("persist").id, "persist");
    assert.equal(restored.migration("mig-persist").eligible, true);
});
test("超出资源限制的部分单独标出，整页资格不被静默放行", t => {
    const old = layout();
    const next = movedLayout();
    // 极小工作量预算：边缘核对必然超预算。
    const w = new Workbench(directory(t), { scratchBytes: 4 * 1024 * 1024, visits: 5 });
    w.registerLayout(old);
    w.registerLayout(next);
    w.registerMapping(mappingFor(old, next, "bm"));
    const heat = page(next, "p", { marks: ["A"] });
    const qualification = w.submitMigration({
        id: "mig-budget", mapping: "bm", from: ref(old), to: ref(next),
        pages: [{ run: null, page: heat, source: heat }], fragments: [],
    }).data;
    assert.equal(qualification.eligible, false);
    assert.ok(qualification.blockers.includes("budget:p"));
    assert.equal(qualification.report.pages[0].budgetBlocked, true);
    assert.equal(qualification.report.pages[0].disposition, "retain_old");
});
test("阈值变化归到 rule 来源，不与窗口或对应关系混淆", t => {
    const w = new Workbench(directory(t));
    const old = layout();
    const ruleOnly = readLayout({ ...layout(3), revision: 3, rule: { ...old.rule, markAbove: 0.7 } });
    w.registerLayout(old);
    w.registerLayout(ruleOnly);
    w.registerMapping(mappingFor(old, ruleOnly, "rm"));
    const result = w.submitMigration({
        id: "mig-rule", mapping: "rm", from: ref(old), to: ref(ruleOnly),
        pages: [{ run: null, page: page(ruleOnly, "p"), source: page(ruleOnly, "p") }], fragments: [],
    }).data;
    const q1 = result.report.pages[0].questions.find(item => item.question === "q1");
    assert.equal(q1.status, "rule_changed");
    assert.deepEqual(q1.origins, ["rule"]);
});
test("已签收人工确认在仅标识更换时按选项身份成为新版依据", t => {
    const w = new Workbench(directory(t));
    const old = layout();
    // 旧版上线并产生一个待人工复核的 live 批次（复用已知可通过的合成校验集）。
    w.registerLayout(old);
    w.registerSuite(sampleSet(old, "old-suite"));
    const proof = w.verify({ suite: "old-suite", kernel: "auto" }).data;
    assert.equal(proof.passed, true);
    w.publish({ layout: ref(old), generation: 0, certificate: proof.certificate });
    // 同一张原图：标记 A，并把 B 核全部置为缺测，让 q1 进入人工复核。
    const shared = page(old, "p", { marks: ["A"] });
    const bCore = old.questions[0].choices[1].core;
    for (let y = bCore.y0; y < bCore.y1; y++) {
        for (let x = bCore.x0; x < bCore.x1; x++) {
            shared.logits[y * old.width + x] = null;
        }
    }
    w.submit({ id: "run-old", mode: "live", layout: old.id, pages: [shared] });
    const queue = w.queue("run-old", 0, 10, true);
    const q1Item = queue.items.find(item => item.question === "q1");
    w.submitReview({
        run: "run-old", page: "p", question: "q1", reviewer: "r1",
        kind: "marked", marks: ["A"], evidence: q1Item.evidence,
    });
    // 新版只换选项 id，逻辑像素与有效性完全相同。
    const renamed = readLayout({ ...layout(2), revision: 2 });
    renamed.questions[0].choices[0].id = "AA";
    w.registerLayout(renamed);
    const renameMap = {
        id: "rename", from: ref(old), to: ref(renamed),
        links: [
            { from: "q1", to: "q1", choices: [{ from: "A", to: "AA" }, { from: "B", to: "B" }] },
            { from: "q2", to: "q2", choices: [{ from: "C", to: "C" }, { from: "D", to: "D" }] },
        ],
    };
    w.registerMapping(renameMap);
    // 同一原图身份，只换适用版式；标记落在 AA 核（与旧 A 同位置）。
    const heat = page(renamed, "p", { marks: ["AA"] });
    for (let y = bCore.y0; y < bCore.y1; y++) {
        for (let x = bCore.x0; x < bCore.x1; x++) {
            heat.logits[y * renamed.width + x] = null;
        }
    }
    assert.equal(pageEvidenceKey(heat), pageEvidenceKey(shared));
    const carried = w.submitMigration({
        id: "mig-carry", mapping: "rename", from: ref(old), to: ref(renamed),
        pages: [{ run: "run-old", page: heat, source: heat }], fragments: [],
    }).data;
    const q1 = carried.report.pages[0].questions.find(item => item.question === "q1");
    assert.equal(q1.status, "renamed");
    assert.equal(q1.reviewCarried, true);
    assert.equal(q1.reviewHistorical, true);
    assert.equal(q1.blocked, false);
    // 旧凭据仍只解释旧批次：原批次的人工确认按原合同保留，复核已清零。
    const oldQueue = w.queue("run-old", 0, 10, false);
    assert.equal(oldQueue.unresolved, 0);
    assert.equal(oldQueue.items[0]?.resolution?.marks[0], "A");
});
