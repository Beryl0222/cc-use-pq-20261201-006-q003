import { digest } from "../contract.js";
import type { Layout } from "../operator/layout.js";
import type {
  CheckPageInput,
  MigrationCheckReport,
  PageCheck,
} from "./check.js";
import { formKey, runMigrationCheck } from "./check.js";
import type { RegionBasis } from "./region.js";
import type { MigrationMapping } from "./mapping.js";
import type { Run } from "../workbench/batch.js";
import type { ReviewInput } from "../workbench/review.js";

/**
 * 迁移资格是对一次切换核对的固化结论。
 * 资源不足、来源缺失或形态未覆盖的部分单独标出，不与可上线部分混在一起。
 */

export interface MigrationQualification {
  id: string;
  mapping: string;
  from: { id: string; revision: number };
  to: { id: string; revision: number };
  inputDigest: string;
  report: MigrationCheckReport;
  /** 本次实际覆盖的裁边形态，逐页精确登记。 */
  coveredForms: string[];
  eligible: boolean;
  blockers: string[];
  certificate: string;
}

export interface MigrationContext {
  runs: ReadonlyMap<string, Run>;
  bases: ReadonlyMap<string, RegionBasis>;
  reviews: ReadonlyMap<string, ReadonlyMap<string, ReviewInput>>;
  budgetVisits: number;
}

function pageBlockers(page: PageCheck): string[] {
  const blockers: string[] = [];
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

export function qualifyMigration(
  id: string,
  from: Layout,
  to: Layout,
  mapping: MigrationMapping,
  inputs: CheckPageInput[],
  context: MigrationContext,
): MigrationQualification {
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
export function formCovered(qualification: MigrationQualification, page: {
  width: number;
  height: number;
  dx: number;
  dy: number;
}): boolean {
  return qualification.coveredForms.includes(
    `${page.width}x${page.height}@${page.dx},${page.dy}`,
  );
}
