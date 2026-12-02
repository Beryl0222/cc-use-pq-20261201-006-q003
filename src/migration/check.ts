import { ContractError, digest, reject } from "../contract.js";
import { decide } from "../operator/decision.js";
import type { ChoiceEvidence, QuestionResult } from "../operator/decision.js";
import { PROBABILITY_SCALE } from "../operator/kernels.js";
import { checkAlignment, pageEvidenceKey } from "../operator/layout.js";
import type { Layout, Page, Rule } from "../operator/layout.js";
import type { Run } from "../workbench/batch.js";
import {
  compareWindows,
  reduceEdge,
  reduceFragments,
  reduceFull,
  requireParity,
} from "./compare.js";
import type { RegionEvidence, WindowComparison } from "./compare.js";
import { buildBasis, readFragment } from "./region.js";
import type { Fragment, RegionBasis } from "./region.js";
import { resolveMapping } from "./mapping.js";
import type { MigrationMapping, ResolvedQuestion } from "./mapping.js";
import type { ReviewInput } from "../workbench/review.js";

/**
 * 切换核对把一次请求内的每份来卷固定到一种页面偏移形态，
 * 逐题用各自适用的版式取证和判读，绝不临时混用两版规则凑答案。
 */

export type CheckDisposition = "eligible" | "retain_old" | "manual";
export type DifferenceOrigin = "window" | "rule" | "mapping";

export interface CheckPageInput {
  run: string | null;
  page: Page;
  /** 调用方随请求提供的整页原图；提供后可做完整复算与逐项 parity 核对。 */
  source: Page | null;
  fragments: Fragment[];
}

export interface ChoiceCheck {
  oldChoice: string | null;
  newChoice: string | null;
  window: WindowComparison | null;
  evidence: RegionEvidence | null;
  oldEvidence: ChoiceEvidence | null;
  blocked: boolean;
}

export interface QuestionCheck {
  question: string;
  status: ResolvedQuestion["status"];
  origins: DifferenceOrigin[];
  decision: QuestionResult | null;
  oldDecision: QuestionResult | null;
  choices: ChoiceCheck[];
  reviewCarried: boolean;
  reviewHistorical: boolean;
  blocked: boolean;
}

export interface PageCheck {
  run: string | null;
  page: string;
  pageKey: string;
  form: string;
  disposition: CheckDisposition;
  questions: QuestionCheck[];
  basisDigest: string | null;
  budgetBlocked: boolean;
}

export interface MigrationCheckReport {
  mapping: string;
  from: { id: string; revision: number };
  to: { id: string; revision: number };
  pages: PageCheck[];
  coveredForms: string[];
  eligibleRuns: string[];
  blockedRuns: string[];
  reportDigest: string;
}

export function formKey(page: Page): string {
  // 裁边形态由输入尺寸与偏移共同确定，不同形态不能借用通过证据。
  return `${page.width}x${page.height}@${page.dx},${page.dy}`;
}

function toChoiceEvidence(evidence: RegionEvidence): ChoiceEvidence {
  const mean = (count: number, sum: number) => (count ? sum / count / PROBABILITY_SCALE : null);
  const coreMean = mean(evidence.coreValid, evidence.coreSum);
  const ringMean = mean(evidence.ringValid, evidence.ringSum);
  return {
    id: evidence.choice,
    coreValid: evidence.coreValid,
    coreSize: evidence.coreSize,
    ringValid: evidence.ringValid,
    ringSize: evidence.ringSize,
    coreMean,
    ringMean,
    score: coreMean === null || ringMean === null
      ? null
      : Math.round(Math.max(0, coreMean - ringMean) * 1_000_000) / 1_000_000,
  };
}

function originsFor(resolved: ResolvedQuestion): DifferenceOrigin[] {
  const origins = new Set<DifferenceOrigin>();
  if (resolved.status === "unmappable") {
    origins.add("mapping");
  }
  if (resolved.status === "window_changed"
      || resolved.choices.some(choice => choice.status === "window_changed")) {
    origins.add("window");
  }
  if (resolved.status === "rule_changed") {
    origins.add("rule");
  }
  return [...origins];
}

function findRun(runs: ReadonlyMap<string, Run>, runId: string | null): Run | null {
  return runId ? runs.get(runId) ?? null : null;
}

function oldChoiceEvidence(run: Run | null, pageId: string, choiceId: string): ChoiceEvidence | null {
  if (!run) {
    return null;
  }
  const page = run.pages.find(item => item.id === pageId);
  for (const question of page?.questions ?? []) {
    const found = question.choices.find(choice => choice.id === choiceId);
    if (found) {
      return found;
    }
  }
  return null;
}

function oldQuestionResult(run: Run | null, pageId: string, questionId: string): QuestionResult | null {
  if (!run) {
    return null;
  }
  return run.pages.find(item => item.id === pageId)?.questions
    .find(question => question.id === questionId) ?? null;
}

function previousPool(evidence: ChoiceEvidence | null) {
  if (!evidence || evidence.coreMean === null || evidence.ringMean === null) {
    return null;
  }
  // 旧批次保存了原始整数计数与均值，可还原概率质量，无需调用方重送共享像素。
  return {
    core: {
      count: evidence.coreValid,
      sum: Math.round(evidence.coreMean * evidence.coreValid * PROBABILITY_SCALE),
    },
    ring: {
      count: evidence.ringValid,
      sum: Math.round(evidence.ringMean * evidence.ringValid * PROBABILITY_SCALE),
    },
  };
}

interface SourceBundle {
  fullPage: Page | null;
  fragments: Fragment[];
  basis: RegionBasis | null;
}

function checkQuestion(
  resolved: ResolvedQuestion,
  rule: Rule,
  page: Page,
  run: Run | null,
  review: ReviewInput | null,
  sources: SourceBundle,
  budgetVisits: number,
): QuestionCheck {
  const origins = originsFor(resolved);
  const oldDecision = oldQuestionResult(run, page.id, resolved.fromQuestion.id);
  if (resolved.status === "unmappable" || !resolved.toQuestion) {
    return {
      question: resolved.fromQuestion.id,
      status: "unmappable",
      origins: ["mapping"],
      decision: null,
      oldDecision,
      choices: resolved.choices.map(link => ({
        oldChoice: link.fromChoice.id,
        newChoice: link.toChoice?.id ?? null,
        window: null,
        evidence: null,
        oldEvidence: oldChoiceEvidence(run, page.id, link.fromChoice.id),
        blocked: true,
      })),
      reviewCarried: false,
      reviewHistorical: Boolean(oldDecision),
      blocked: true,
    };
  }

  let usedVisits = 0;
  let budgetBlocked = false;
  const choiceChecks: ChoiceCheck[] = resolved.choices.map(link => {
    const oldEvidence = oldChoiceEvidence(run, page.id, link.fromChoice.id);
    const window = compareWindows(link.fromChoice, link.toChoice!, page);
    const previous = previousPool(oldEvidence);
    let evidence: RegionEvidence;
    if (sources.fullPage) {
      // 有原图：增量路径走边缘，并与独立整页归约逐项核对。
      evidence = previous
        ? reduceEdge(link.fromChoice, link.toChoice!, page, previous, [], true)
        : reduceFull(link.toChoice!, page);
      requireParity(evidence);
    } else if (previous && sources.basis) {
      // 无原图但有区域依据和旧池：只接受覆盖变化边缘的散片。
      evidence = reduceEdge(link.fromChoice, link.toChoice!, page, previous, sources.fragments, false);
    } else if (sources.basis) {
      evidence = reduceFragments(link.toChoice!, page, sources.fragments);
    } else {
      throw new ContractError(
        "unknown_region_basis",
        `页面 ${page.id} 没有区域依据，不能从散片推定来源`,
        422,
      );
    }
    usedVisits += evidence.visits;
    if (usedVisits > budgetVisits) {
      budgetBlocked = true;
    }
    return {
      oldChoice: link.fromChoice.id,
      newChoice: link.toChoice!.id,
      window,
      evidence,
      oldEvidence,
      blocked: evidence.source === "blocked" || budgetBlocked,
    };
  });

  const blocked = choiceChecks.some(choice => choice.blocked);
  // 判读严格使用新版式自己的规则与题目结构，不与旧版临时混用。
  const decision = blocked
    ? null
    : decide(resolved.toQuestion, rule, choiceChecks.map(choice => toChoiceEvidence(choice.evidence!)));

  // 题义、逻辑像素与有效性全同，仅标识/顺序变化时，已签收的人工意见才可按选项身份迁用。
  const semanticSame = (resolved.status === "identical" || resolved.status === "renamed")
    && !blocked && choiceChecks.every(choice => choice.window?.status === "same");
  const reviewHistorical = oldDecision !== null || review !== null;
  return {
    question: resolved.fromQuestion.id,
    status: resolved.status,
    origins,
    decision,
    oldDecision,
    choices: choiceChecks,
    reviewCarried: semanticSame && review !== null,
    reviewHistorical,
    blocked,
  };
}

export interface CheckContext {
  runs: ReadonlyMap<string, Run>;
  bases: ReadonlyMap<string, RegionBasis>;
  /** 已签收的人工确认，按 run 再按 page:question 索引。 */
  reviews: ReadonlyMap<string, ReadonlyMap<string, ReviewInput>>;
  budgetVisits: number;
}

export function runMigrationCheck(
  from: Layout,
  to: Layout,
  mapping: MigrationMapping,
  inputs: CheckPageInput[],
  context: CheckContext,
): MigrationCheckReport {
  const resolved = resolveMapping(from, to, mapping);
  const resolvedByFrom = new Map(resolved.map(item => [item.fromQuestion.id, item]));
  const coveredForms = new Set<string>();
  const eligibleRuns = new Set<string>();
  const blockedRuns = new Set<string>();
  const pages: PageCheck[] = [];

  for (const input of inputs) {
    const page = input.page;
    checkAlignment(to, page);
    checkAlignment(from, page);
    const pageKey = pageEvidenceKey(page);
    coveredForms.add(formKey(page));
    const run = findRun(context.runs, input.run);
    if (input.run && !run) {
      reject(`切换核对引用了不存在的批次 ${input.run}`);
    }
    let basis: RegionBasis | null = context.bases.get(`${to.id}:${to.revision}:${pageKey}`)
      ?? context.bases.get(`${from.id}:${from.revision}:${pageKey}`) ?? null;

    let fullPage: Page | null = null;
    if (input.source) {
      if (pageEvidenceKey(input.source) !== pageKey) {
        reject(`页面 ${page.id} 随附原图与页面身份不一致`);
      }
      fullPage = input.source;
      basis = buildBasis(input.source, to, input.run);
    }
    // 散片必须落到已确认依据上；本页随原图建立的临时依据也可用于解释同批散片。
    const basisForFragments = new Map(context.bases);
    if (basis) {
      basisForFragments.set(`${to.id}:${to.revision}:${pageKey}`, basis);
    }
    const fragments = input.fragments.map(item => readFragment(item, basisForFragments));

    const bundle: SourceBundle = { fullPage, fragments, basis };
    const runReviews = input.run ? context.reviews.get(input.run) : undefined;
    const questions = from.questions.map(question => {
      const review = runReviews?.get(`${page.id}:${question.id}`) ?? null;
      return checkQuestion(
        resolvedByFrom.get(question.id)!, to.rule, page, run, review, bundle, context.budgetVisits,
      );
    });

    const anyBlocked = questions.some(question => question.blocked);
    const disposition: CheckDisposition = anyBlocked
      ? (questions.some(question => question.status === "unmappable") ? "manual" : "retain_old")
      : "eligible";
    if (input.run) {
      (anyBlocked ? blockedRuns : eligibleRuns).add(input.run);
    }
    pages.push({
      run: input.run,
      page: page.id,
      pageKey,
      form: formKey(page),
      disposition,
      questions,
      basisDigest: basis?.digest ?? null,
      budgetBlocked: questions.some(question => question.choices.some(choice => choice.blocked)),
    });
  }

  const body = {
    mapping: mapping.id,
    from: { id: from.id, revision: from.revision },
    to: { id: to.id, revision: to.revision },
    pages,
    coveredForms: [...coveredForms].sort(),
  };
  return {
    ...body,
    eligibleRuns: [...eligibleRuns].sort(),
    blockedRuns: [...blockedRuns].sort(),
    reportDigest: digest(body),
  };
}

/** 校验员重跑后定位受影响面：返回证据指纹变化的题。 */
export function impactSurface(previous: MigrationCheckReport, current: MigrationCheckReport): string[] {
  const surface: string[] = [];
  for (const page of current.pages) {
    const oldPage = previous.pages.find(item => item.pageKey === page.pageKey);
    for (const question of page.questions) {
      const oldQuestion = oldPage?.questions.find(item => item.question === question.question);
      const signature = (items: QuestionCheck["choices"]) =>
        items.map(choice => (choice.evidence
          ? digest({ e: choice.evidence.choice, c: choice.evidence.coreSum, r: choice.evidence.ringSum })
          : "blocked")).join("|");
      if (signature(question.choices) !== signature(oldQuestion?.choices ?? [])) {
        surface.push(`${page.page}/${question.question}`);
      }
    }
  }
  return surface;
}
