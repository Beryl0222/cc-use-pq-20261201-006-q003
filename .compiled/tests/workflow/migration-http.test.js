import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readLayout } from "../../src/operator/layout.js";
import { layout, page, ref, request } from "../scenarios.js";
import { launch } from "../service.js";
function movedLayout() {
    const next = readLayout({ ...layout(2), revision: 2 });
    next.questions[0].choices[0].core = { x0: 4, y0: 2, x1: 6, y1: 4 };
    return next;
}
test("双版式迁移走真实 HTTP 入口：映射、依据、资格、形态核验与重跑", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "mark-mig-http-"));
    t.after(async () => { await rm(dir, { recursive: true, force: true }); });
    const server = await launch(dir);
    t.after(server.close);
    const { origin } = server;
    const old = layout();
    const next = movedLayout();
    assert.equal((await request(origin, "/layouts", old)).status, 201);
    assert.equal((await request(origin, "/layouts", next)).status, 201);
    const mapping = {
        id: "http-map", from: ref(old), to: ref(next),
        links: old.questions.map(question => ({
            from: question.id, to: question.id,
            choices: question.choices.map(choice => ({ from: choice.id, to: choice.id })),
        })),
    };
    const mapped = await request(origin, "/mappings", mapping);
    assert.equal(mapped.status, 201);
    assert.equal((await request(origin, "/mappings", mapping)).status, 200);
    const fetched = await request(origin, "/mappings/http-map");
    assert.equal(fetched.value.id, "http-map");
    const heat = page(next, "p", { marks: ["A"] });
    const basis = await request(origin, "/region-bases", { layout: ref(next), run: null, page: heat });
    assert.equal(basis.status, 201);
    assert.equal((await request(origin, "/region-bases", { layout: ref(next), run: null, page: heat })).status, 200);
    const payload = {
        id: "http-mig", mapping: "http-map", from: ref(old), to: ref(next),
        pages: [{ run: null, page: heat, source: heat }], fragments: [],
    };
    const qualified = await request(origin, "/migrations", payload);
    assert.equal(qualified.status, 201);
    assert.equal(qualified.value.data.eligible, true);
    assert.equal((await request(origin, "/migrations", payload)).status, 200);
    const stored = await request(origin, "/migrations/http-mig");
    assert.equal(stored.value.report.pages[0].disposition, "eligible");
    const covered = await request(origin, "/migrations/http-mig/forms?width=16&height=12&dx=0&dy=0");
    assert.equal(covered.value.covered, true);
    const uncovered = await request(origin, "/migrations/http-mig/forms?width=16&height=12&dx=2&dy=0");
    assert.equal(uncovered.value.covered, false);
    const badQuery = await request(origin, "/migrations/http-mig/forms?width=16&height=12&dx=0");
    assert.equal(badQuery.status, 422);
    const rerun = await request(origin, "/migration-reruns", payload);
    assert.equal(rerun.value.matches, true);
    assert.deepEqual(rerun.value.impact, []);
    // 无区域依据的散片在 HTTP 层被拒。
    const stray = await request(origin, "/migrations", {
        id: "http-stray", mapping: "http-map", from: ref(old), to: ref(next),
        pages: [{ run: null, page: heat, source: null }],
        fragments: [{
                pageKey: basis.value.data.pageKey,
                rect: { x0: 0, y0: 0, x1: 2, y1: 2 }, dx: 0, dy: 0, logits: [0, 0, 0, 0],
            }],
    });
    // 该散片有依据（刚建立），但覆盖不足 -> 资格不通过而非入口报错。
    assert.equal(stray.status, 201);
    assert.equal(stray.value.data.eligible, false);
});
