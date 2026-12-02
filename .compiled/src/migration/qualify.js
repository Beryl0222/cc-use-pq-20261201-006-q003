import { digest } from "../contract.js";
import { formKey, runMigrationCheck } from "./check.js";
function pageBlockers(page) {
    const blockers = [];
    if (page.budgetBlocked) {
        blockers.push(`budget:${page.page}`);
    }
    for (const question of page.questions) {
        if (question.status === "unmappable") {
            blockers.push(`unmappable:${page.page}/${question.question}`);
            continue;
        }
        if (question.blocked) {
            blockers.push(`evidence:${page.page}/${question.question}`);
        }
    }
    return blockers;
}
export function qualifyMigration(id, from, to, mapping, inputs, context) {
    const report = runMigrationCheck(from, to, mapping, inputs, context);
    const blockers = report.pages.flatMap(pageBlockers);
    const coveredForms = [...new Set(inputs.map(input => formKey(input.page)))].sort();
    const parityFailure = report.pages
        .flatMap(page => page.questions)
        .flatMap(question => question.choices)
        .some(choice => choice.evidence?.parity === false);
    if (parityFailure) {
        blockers.push("parity_failed");
    }
    const body = {
        id,
        mapping: mapping.id,
        from: { id: from.id, revision: from.revision },
        to: { id: to.id, revision: to.revision },
        inputs: inputs.map(input => ({
            run: input.run,
            pageKey: report.pages.find(page => page.page === input.page.id)?.pageKey,
            form: formKey(input.page),
            hasSource: input.source !== null,
            fragments: input.fragments.length,
        })),
    };
    const qualified = {
        id,
        mapping: mapping.id,
        from: { id: from.id, revision: from.revision },
        to: { id: to.id, revision: to.revision },
        inputDigest: digest(body),
        report,
        coveredForms,
        eligible: blockers.length === 0,
        blockers,
    };
    return { ...qualified, certificate: digest(qualified) };
}
/**
 * 形态隔离：候选只在芯片预算内核过某些 (尺寸,偏移) 形态，
 * 之后遇到未覆盖的裁边形态必须单独处理，不能借用其他形态的通过证据。
 */
export function formCovered(qualification, page) {
    return qualification.coveredForms.includes(`${page.width}x${page.height}@${page.dx},${page.dy}`);
}
