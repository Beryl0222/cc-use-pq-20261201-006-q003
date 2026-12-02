import { ContractError, digest } from "../contract.js";
import { area, expand } from "../operator/layout.js";
import { geometry } from "../operator/geometry.js";
import { probabilityUnits, sparsePool } from "../operator/kernels.js";
import { coversPoint, fragmentValue } from "./region.js";
function boxesFor(choice, page) {
    // 复用算子的裁剪语义，保证窗口证据与在线判读看到的像素完全一致。
    const synthetic = {
        id: "compare", revision: 1, width: page.width, height: page.height,
        maxShift: 32, rule: { minCoverage: 0, clearBelow: 0, markAbove: 1, singleMargin: 0 },
        questions: [{ id: "q", maxMarks: 1, choices: [choice] }],
    };
    const window = geometry(synthetic, page).windows[0][0];
    return { core: window.core, outer: window.outer };
}
function roleAt(boxes, x, y) {
    const inCore = x >= boxes.core.x0 && x < boxes.core.x1
        && y >= boxes.core.y0 && y < boxes.core.y1;
    if (inCore) {
        return "core";
    }
    const inOuter = x >= boxes.outer.x0 && x < boxes.outer.x1
        && y >= boxes.outer.y0 && y < boxes.outer.y1;
    return inOuter ? "ring" : "outside";
}
function unionRect(a, b) {
    return {
        x0: Math.min(a.x0, b.x0),
        y0: Math.min(a.y0, b.y0),
        x1: Math.max(a.x1, b.x1),
        y1: Math.max(a.y1, b.y1),
    };
}
export function windowStatus(oldChoice, newChoice) {
    const coreMoved = oldChoice.core.x0 !== newChoice.core.x0 || oldChoice.core.y0 !== newChoice.core.y0
        || oldChoice.core.x1 !== newChoice.core.x1 || oldChoice.core.y1 !== newChoice.core.y1;
    if (!coreMoved && oldChoice.border === newChoice.border) {
        return "same";
    }
    const sameSize = area(oldChoice.core) === area(newChoice.core);
    return oldChoice.border === newChoice.border ? (sameSize ? "moved" : "resized") : "ring_changed";
}
export function compareWindows(oldChoice, newChoice, page) {
    const oldBoxes = boxesFor(oldChoice, page);
    const newBoxes = boxesFor(newChoice, page);
    const union = unionRect(oldBoxes.outer, newBoxes.outer);
    let edgePixels = 0;
    let sharedPixels = 0;
    for (let y = union.y0; y < union.y1; y++) {
        for (let x = union.x0; x < union.x1; x++) {
            const oldRole = roleAt(oldBoxes, x, y);
            const newRole = roleAt(newBoxes, x, y);
            if (oldRole === newRole && oldRole !== "outside") {
                sharedPixels++;
            }
            else if (newRole !== "outside" || oldRole !== "outside") {
                edgePixels++;
            }
        }
    }
    return {
        choice: newChoice.id,
        status: windowStatus(oldChoice, newChoice),
        union,
        edgePixels,
        sharedPixels,
        oldBoxes,
        newBoxes,
    };
}
function emptyPool() {
    return { count: 0, sum: 0 };
}
function add(target, logit) {
    target.count++;
    target.sum += probabilityUnits(logit);
}
function remove(target, logit) {
    target.count--;
    target.sum -= probabilityUnits(logit);
}
/** 把同一行相邻的缺测游程合并成尽量少的矩形，便于调用方按区域补齐。 */
function mergeMissing(missing, rect) {
    if (area(rect) === 0) {
        return;
    }
    const last = missing.at(-1);
    if (last && last.y0 === rect.y0 && last.y1 === rect.y1 && last.x1 === rect.x0) {
        last.x1 = rect.x1;
        return;
    }
    missing.push({ ...rect });
}
function pageSource(page) {
    return {
        has: () => true,
        value: (x, y) => page.logits[y * page.width + x],
    };
}
function fragmentSource(fragments) {
    return {
        has: (x, y) => fragments.some(fragment => coversPoint(fragment, x, y)),
        value: (x, y) => {
            const fragment = fragments.find(item => coversPoint(item, x, y));
            return fragment ? fragmentValue(fragment, x, y) : null;
        },
    };
}
function independentPool(choice, page) {
    const synthetic = {
        id: "compare", revision: 1, width: page.width, height: page.height,
        maxShift: 32, rule: { minCoverage: 0, clearBelow: 0, markAbove: 1, singleMargin: 0 },
        questions: [{ id: "q", maxMarks: 1, choices: [choice] }],
    };
    return sparsePool(page, geometry(synthetic, page).windows[0][0]);
}
function sizesFor(choice) {
    const coreSize = area(choice.core);
    return { coreSize, ringSize: area(expand(choice.core, choice.border)) - coreSize };
}
/**
 * 用变化边缘把旧窗口的池更新成新窗口的池。
 * 角色不变的共享像素保持原贡献，只处理对称差像素，访问量与边缘规模成正比。
 */
export function reduceEdge(oldChoice, newChoice, page, previous, fragments, allowFullPage) {
    const comparison = compareWindows(oldChoice, newChoice, page);
    const source = allowFullPage ? pageSource(page) : fragmentSource(fragments);
    const core = { ...previous.core };
    const ring = { ...previous.ring };
    const missing = [];
    let visits = 0;
    const { union, oldBoxes, newBoxes } = comparison;
    for (let y = union.y0; y < union.y1; y++) {
        let missingStart = -1;
        const flush = (xEnd) => {
            if (missingStart >= 0) {
                mergeMissing(missing, { x0: missingStart, x1: xEnd, y0: y, y1: y + 1 });
                missingStart = -1;
            }
        };
        for (let x = union.x0; x < union.x1; x++) {
            const oldRole = roleAt(oldBoxes, x, y);
            const newRole = roleAt(newBoxes, x, y);
            if (oldRole === newRole || (oldRole === "outside" && newRole === "outside")) {
                flush(x);
                continue;
            }
            visits++;
            if (!source.has(x, y)) {
                if (missingStart < 0) {
                    missingStart = x;
                }
                continue;
            }
            flush(x);
            const logit = source.value(x, y);
            if (logit === null) {
                continue;
            }
            if (oldRole === "core") {
                remove(core, logit);
            }
            else if (oldRole === "ring") {
                remove(ring, logit);
            }
            if (newRole === "core") {
                add(core, logit);
            }
            else if (newRole === "ring") {
                add(ring, logit);
            }
        }
        flush(union.x1);
    }
    const { coreSize, ringSize } = sizesFor(newChoice);
    const blocked = missing.length > 0;
    let parity = null;
    if (allowFullPage) {
        const direct = independentPool(newChoice, page);
        parity = direct.core.count === core.count && direct.core.sum === core.sum
            && direct.ring.count === ring.count && direct.ring.sum === ring.sum;
    }
    return {
        choice: newChoice.id,
        coreValid: core.count,
        coreSize,
        ringValid: ring.count,
        ringSize,
        coreSum: core.sum,
        ringSum: ring.sum,
        source: blocked ? "blocked" : (allowFullPage ? "edge" : "fragment"),
        visits,
        missing,
        parity,
    };
}
/**
 * 无旧池可复用时，从散片归约一个新窗口；散片覆盖不到的像素单独标出。
 */
export function reduceFragments(newChoice, page, fragments) {
    const boxes = boxesFor(newChoice, page);
    const source = fragmentSource(fragments);
    const core = emptyPool();
    const ring = emptyPool();
    const missing = [];
    let visits = 0;
    for (let y = boxes.outer.y0; y < boxes.outer.y1; y++) {
        let missingStart = -1;
        const flush = (xEnd) => {
            if (missingStart >= 0) {
                mergeMissing(missing, { x0: missingStart, x1: xEnd, y0: y, y1: y + 1 });
                missingStart = -1;
            }
        };
        for (let x = boxes.outer.x0; x < boxes.outer.x1; x++) {
            const role = roleAt(boxes, x, y);
            if (role === "outside") {
                flush(x);
                continue;
            }
            visits++;
            if (!source.has(x, y)) {
                if (missingStart < 0) {
                    missingStart = x;
                }
                continue;
            }
            flush(x);
            const logit = source.value(x, y);
            if (logit === null) {
                continue;
            }
            add(role === "core" ? core : ring, logit);
        }
        flush(boxes.outer.x1);
    }
    const { coreSize, ringSize } = sizesFor(newChoice);
    return {
        choice: newChoice.id,
        coreValid: core.count,
        coreSize,
        ringValid: ring.count,
        ringSize,
        coreSum: core.sum,
        ringSum: ring.sum,
        source: missing.length ? "blocked" : "fragment",
        visits,
        missing,
        parity: null,
    };
}
/**
 * 整页原图在新版窗口上的独立归约，作为增量路径的逐项一致性基准。
 */
export function reduceFull(newChoice, page) {
    const pool = independentPool(newChoice, page);
    const boxes = boxesFor(newChoice, page);
    const { coreSize, ringSize } = sizesFor(newChoice);
    return {
        choice: newChoice.id,
        coreValid: pool.core.count,
        coreSize,
        ringValid: pool.ring.count,
        ringSize,
        coreSum: pool.core.sum,
        ringSum: pool.ring.sum,
        source: "full",
        visits: area(boxes.outer),
        missing: [],
        parity: true,
    };
}
export function evidenceFingerprint(evidence) {
    return digest({
        choice: evidence.choice,
        coreValid: evidence.coreValid,
        coreSum: evidence.coreSum,
        ringValid: evidence.ringValid,
        ringSum: evidence.ringSum,
    });
}
export function requireParity(evidence) {
    if (evidence.parity === false) {
        throw new ContractError("parity_failed", `选项 ${evidence.choice} 的增量归约与独立归约不一致`, 500);
    }
}
