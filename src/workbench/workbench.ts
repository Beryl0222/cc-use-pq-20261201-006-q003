import { ContractError, conflict, digest, id, integer, list, missing, object, reject } from "../contract.js";
import { DEFAULT_BUDGET, readKernel } from "../operator/execute.js";
import type { Budget } from "../operator/execute.js";
import { layoutKey, readLayout, readPage, readRef } from "../operator/layout.js";
import { profile } from "../operator/profile.js";
import type { Layout } from "../operator/layout.js";
import { activate, getLayout, readActivation, readCertificate, releaseUsable } from "../release/catalog.js";
import type { Release } from "../release/catalog.js";
import { characterize, readSuite } from "../release/suite.js";
import type { Suite, SuiteSummary } from "../release/suite.js";
import { qualify } from "../release/verify.js";
import type { Qualification } from "../release/verify.js";
import { executeBatch, readPages, readRun, runHeader } from "./batch.js";
import type { Run, RunHeader } from "./batch.js";
import { replayRun } from "./replay.js";
import { checkReview, readReview, reviewKey, reviewQueue } from "./review.js";
import type { ReviewInput } from "./review.js";
import { GENESIS, Journal } from "./journal.js";
import { readMapping, resolveMapping } from "../migration/mapping.js";
import type { MigrationMapping } from "../migration/mapping.js";
import { buildBasis, basisKey, readFragment } from "../migration/region.js";
import type { RegionBasis } from "../migration/region.js";
import { qualifyMigration, formCovered } from "../migration/qualify.js";
import type { MigrationQualification } from "../migration/qualify.js";
import type { CheckPageInput } from "../migration/check.js";
import { impactSurface } from "../migration/check.js";

interface RegisteredSuite {
  suite: Suite;
  summary: SuiteSummary;
}

type Event =
  | { type: "layout"; layout: Layout }
  | { type: "suite"; registered: RegisteredSuite }
  | { type: "qualification"; report: Qualification }
  | { type: "release"; release: Release }
  | { type: "run"; run: Run }
  | { type: "review"; review: ReviewInput }
  | { type: "mapping"; mapping: MigrationMapping }
  | { type: "region_basis"; basis: RegionBasis }
  | { type: "migration"; qualification: MigrationQualification };

interface Change<T> {
  result: T;
  event?: Event;
}

type Registration<T> = { data: T; replay: boolean };

export class Workbench {
  private readonly layouts = new Map<string, Layout>();
  private readonly suites = new Map<string, RegisteredSuite>();
  private readonly reports = new Map<string, Qualification>();
  private readonly releases = new Map<string, Release[]>();
  private readonly runs = new Map<string, Run>();
  private readonly reviews = new Map<string, Map<string, ReviewInput>>();
  private readonly mappings = new Map<string, MigrationMapping>();
  private readonly regionBases = new Map<string, RegionBasis>();
  private readonly migrations = new Map<string, MigrationQualification>();
  private readonly journal: Journal<Event>;
  private readonly budget: Readonly<Budget>;
  private index = 0;
  private previous = GENESIS;

  constructor(directory: string, budget: Readonly<Budget> = DEFAULT_BUDGET) {
    this.budget = { ...budget };
    this.journal = new Journal<Event>(directory);
    this.refresh();
  }

  private refresh(): void {
    const last = this.journal.lastIndex();
    if (last < this.index) {
      this.broken("已加载的记录尾部消失");
    }
    if (this.index < last) {
      // 另一进程的硬链接可能刚可见。应在返回读取或重试结果前确保目录已同步。
      this.journal.ensureDurable();
    }
    while (this.index < last) {
      const entry = this.journal.read(this.index + 1, this.previous);
      if (!entry) {
        this.broken(`记录序列缺少第 ${this.index + 1} 项`);
      }
      this.apply(entry.event);
      this.index = entry.index;
      this.previous = entry.hash;
    }
  }

  private broken(message: string): never {
    throw new ContractError("ledger_damaged", message, 503);
  }

  private apply(event: Event): void {
    switch (event.type) {
      case "layout": {
        const key = layoutKey(event.layout);
        if (this.layouts.has(key)) {
          this.broken("版式修订重复入账");
        }
        this.layouts.set(key, event.layout);
        return;
      }
      case "suite": {
        const { registered } = event;
        if (this.suites.has(registered.suite.id) || !this.layouts.has(layoutKey(registered.suite.layout))) {
          this.broken("校验集重复或缺少版式");
        }
        this.suites.set(registered.suite.id, registered);
        return;
      }
      case "qualification": {
        const { report } = event;
        const suite = this.suites.get(report.suite.id);
        if (this.reports.has(report.certificate) || !suite || suite.summary.fingerprint !== report.suite.fingerprint) {
          this.broken("校验证明重复或校验集引用无效");
        }
        this.reports.set(report.certificate, report);
        return;
      }
      case "release": {
        const { release } = event;
        const history = this.releases.get(release.layout.id) ?? [];
        const report = this.reports.get(release.certificate);
        if (release.generation !== history.length + 1 || !report?.passed
            || layoutKey(report.layout) !== layoutKey(release.layout)) {
          this.broken("发布记录缺代或未引用有效证明");
        }
        history.push(release);
        this.releases.set(release.layout.id, history);
        return;
      }
      case "run": {
        const { run } = event;
        if (this.runs.has(run.id) || !this.layouts.has(layoutKey(run.layout))) {
          this.broken("批次重复或引用缺失版式");
        }
        if (run.generation !== null) {
          const source = this.releases.get(run.layout.id)?.[run.generation - 1];
          if (!source || source.certificate !== run.certificate || source.layout.revision !== run.layout.revision) {
            this.broken("批次引用的发布代与证据不一致");
          }
        }
        this.runs.set(run.id, run);
        return;
      }
      case "review": {
        const { review } = event;
        const run = this.runs.get(review.run);
        const entries = this.reviews.get(review.run) ?? new Map<string, ReviewInput>();
        const key = reviewKey(review);
        if (!run || entries.has(key)) {
          this.broken("人工确认重复或缺少在线批次");
        }
        checkReview(run, getLayout(this.layouts, run.layout), review);
        entries.set(key, review);
        this.reviews.set(review.run, entries);
        return;
      }
      case "mapping": {
        const { mapping } = event;
        if (this.mappings.has(mapping.id) || !this.layouts.has(layoutKey(mapping.from))
            || !this.layouts.has(layoutKey(mapping.to))) {
          this.broken("映射重复或引用了未登记版式");
        }
        // 入账时再次解析，确保映射与两版的题/选项结构一致。
        resolveMapping(
          getLayout(this.layouts, mapping.from),
          getLayout(this.layouts, mapping.to),
          mapping,
        );
        this.mappings.set(mapping.id, mapping);
        return;
      }
      case "region_basis": {
        const { basis } = event;
        const key = basisKey(basis);
        if (this.regionBases.has(key)) {
          this.broken("区域依据重复入账");
        }
        if (basis.run !== null && !this.runs.has(basis.run)) {
          this.broken("区域依据引用了不存在的批次");
        }
        this.regionBases.set(key, basis);
        return;
      }
      case "migration": {
        const { qualification } = event;
        if (this.migrations.has(qualification.id)
            || !this.mappings.has(qualification.mapping)) {
          this.broken("迁移资格重复或缺少映射");
        }
        this.migrations.set(qualification.id, qualification);
        return;
      }
      default:
        this.broken("无法识别记录类型");
    }
  }

  private transact<T>(decide: () => Change<T>): T {
    for (let attempt = 0; attempt < 8; attempt++) {
      this.refresh();
      const { result, event } = decide();
      if (!event) {
        return structuredClone(result);
      }
      const written = this.journal.append(this.index + 1, this.previous, event);
      if (written) {
        this.apply(written.event);
        this.index = written.index;
        this.previous = written.hash;
        return structuredClone(result);
      }
    }
    throw new ContractError("ledger_busy", "记录争用，请用同一输入重试", 503);
  }

  registerLayout(value: unknown): Registration<Layout> {
    const layout = readLayout(value);
    return this.transact(() => {
      const current = this.layouts.get(layoutKey(layout));
      if (current && digest(current) !== digest(layout)) {
        conflict("已登记版式修订内容不同");
      }
      return {
        result: { data: current ?? layout, replay: Boolean(current) },
        event: current ? undefined : { type: "layout", layout },
      };
    });
  }

  layout(idValue: string, revision: number): Layout {
    this.refresh();
    return structuredClone(getLayout(this.layouts, readRef({ id: idValue, revision })));
  }

  registerSuite(value: unknown): Registration<SuiteSummary> {
    const suite = readSuite(value);
    return this.transact(() => {
      const current = this.suites.get(suite.id);
      const summary = characterize(suite, getLayout(this.layouts, suite.layout));
      if (current && current.summary.fingerprint !== summary.fingerprint) {
        conflict("校验集标识已经指向其他内容");
      }
      return {
        result: { data: current?.summary ?? summary, replay: Boolean(current) },
        event: current ? undefined : { type: "suite", registered: { suite, summary } },
      };
    });
  }

  suite(suiteId: string): SuiteSummary {
    this.refresh();
    const registered = this.suites.get(id(suiteId, "suite"));
    if (!registered) {
      missing("未登记该校验集");
    }
    return structuredClone(registered.summary);
  }

  verify(value: unknown): Registration<Qualification> {
    const row = object(value, "qualification", ["suite", "kernel"]);
    const suiteId = id(row.suite, "suite");
    const kernel = readKernel(row.kernel);
    return this.transact(() => {
      const registered = this.suites.get(suiteId);
      if (!registered) {
        missing("未登记该校验集");
      }
      const layout = getLayout(this.layouts, registered.suite.layout);
      const report = qualify(registered.suite, registered.summary, layout, kernel, this.budget);
      const current = this.reports.get(report.certificate);
      return {
        result: { data: current ?? report, replay: Boolean(current) },
        event: current ? undefined : { type: "qualification", report },
      };
    });
  }

  qualification(certificate: string): Qualification {
    this.refresh();
    const value = this.reports.get(readCertificate(certificate));
    if (!value) {
      missing("未登记该校验证明");
    }
    return structuredClone(value);
  }

  publish(value: unknown): Registration<Release> {
    const input = readActivation(value);
    return this.transact<Registration<Release>>(() => {
      const history = this.releases.get(input.layout.id) ?? [];
      const prior = history[input.generation];
      if (prior && prior.certificate === input.certificate && layoutKey(prior.layout) === layoutKey(input.layout)) {
        return { result: { data: prior, replay: true } };
      }
      getLayout(this.layouts, input.layout);
      const report = this.reports.get(input.certificate);
      const release = activate(history.at(-1), input, report, this.budget);
      return { result: { data: release, replay: false }, event: { type: "release", release } };
    });
  }

  releaseHistory(layoutId: string, limit: number, before: number | null): Release[] {
    this.refresh();
    const entries = this.releases.get(id(layoutId, "layout")) ?? [];
    const end = before === null ? entries.length : Math.min(before - 1, entries.length);
    return structuredClone(entries.slice(Math.max(0, end - limit), end).reverse());
  }

  profile(value: unknown) {
    const request = object(value, "profile", ["layout", "pages"]);
    const layout = readRef(request.layout);
    const pages = readPages(request.pages);
    this.refresh();
    return profile(getLayout(this.layouts, layout), pages, this.budget);
  }

  submit(value: unknown): Registration<RunHeader> {
    const request = readRun(value);
    const fingerprint = digest(request);
    return this.transact<Registration<RunHeader>>(() => {
      const prior = this.runs.get(request.id);
      if (prior) {
        if (prior.inputDigest !== fingerprint) {
          conflict("批次标识已经绑定其他输入");
        }
        return { result: { data: runHeader(prior), replay: true } };
      }
      let kernel = request.kernel;
      let release: Release | null = null;
      let layout: Layout;
      if (typeof request.target === "string") {
        release = this.releases.get(request.target)?.at(-1) ?? null;
        if (!release) {
          missing("该版式没有已发布修订");
        }
        if (request.requestedGeneration !== null && request.requestedGeneration !== release.generation) {
          conflict("在线批次引用的发布代已切换");
        }
        releaseUsable(release, this.budget);
        layout = getLayout(this.layouts, release.layout);
        kernel = release.kernel;
      } else {
        layout = getLayout(this.layouts, request.target);
      }
      const run = executeBatch(request, layout, kernel, release, this.budget);
      return { result: { data: runHeader(run), replay: false }, event: { type: "run", run } };
    });
  }

  replay(value: unknown) {
    const request = readRun(value);
    this.refresh();
    const run = this.requireRun(request.id);
    return replayRun(run, request, getLayout(this.layouts, run.layout), this.budget);
  }

  submitReview(value: unknown): Registration<ReviewInput> {
    const input = readReview(value);
    return this.transact(() => {
      const run = this.requireRun(input.run);
      const prior = this.reviews.get(run.id)?.get(reviewKey(input));
      if (prior && digest(prior) !== digest(input)) {
        conflict("该题已有人工确认");
      }
      if (!prior) {
        checkReview(run, getLayout(this.layouts, run.layout), input);
      }
      return {
        result: { data: prior ?? input, replay: Boolean(prior) },
        event: prior ? undefined : { type: "review", review: input },
      };
    });
  }

  queue(runId: string, offset: number, limit: number, pendingOnly: boolean) {
    this.refresh();
    const run = this.requireRun(runId);
    return structuredClone(reviewQueue(run, this.reviews.get(run.id) ?? new Map(), offset, limit, pendingOnly));
  }

  private requireRun(runId: string): Run {
    const result = this.runs.get(id(runId, "run"));
    if (!result) {
      missing("未找到该批次");
    }
    return result;
  }

  run(runId: string): RunHeader {
    this.refresh();
    return structuredClone(runHeader(this.requireRun(runId)));
  }

  page(runId: string, pageId: string) {
    this.refresh();
    const safePageId = id(pageId, "page");
    const result = this.runs.get(id(runId, "run"))?.pages.find(page => page.id === safePageId);
    if (!result) {
      missing("未找到该批次的页面证据");
    }
    return structuredClone(result);
  }

  registerMapping(value: unknown): Registration<MigrationMapping> {
    const mapping = readMapping(value);
    return this.transact<Registration<MigrationMapping>>(() => {
      const current = this.mappings.get(mapping.id);
      if (current) {
        if (digest(current) !== digest(mapping)) {
          conflict("映射标识已经指向其他题/选项对应关系");
        }
        return { result: { data: current, replay: true } };
      }
      // 提前解析，引用不存在的题或拆并会被拒绝。
      resolveMapping(
        getLayout(this.layouts, mapping.from),
        getLayout(this.layouts, mapping.to),
        mapping,
      );
      return { result: { data: mapping, replay: false }, event: { type: "mapping", mapping } };
    });
  }

  mapping(mappingId: string): MigrationMapping {
    this.refresh();
    const result = this.mappings.get(id(mappingId, "mapping"));
    if (!result) {
      missing("未登记该双版式映射");
    }
    return structuredClone(result);
  }

  establishBasis(value: unknown): Registration<RegionBasis> {
    const row = object(value, "basis", ["layout", "run", "page"]);
    const layoutRef = readRef(row.layout);
    const runId = row.run === undefined || row.run === null ? null : id(row.run, "basis.run");
    const page = readPage(row.page, "basis.page");
    return this.transact<Registration<RegionBasis>>(() => {
      const layout = getLayout(this.layouts, layoutRef);
      if (runId !== null && !this.runs.has(runId)) {
        missing("区域依据引用的批次不存在");
      }
      const basis = buildBasis(page, layout, runId);
      const key = basisKey(basis);
      const current = this.regionBases.get(key);
      if (current) {
        return { result: { data: structuredClone(current), replay: true } };
      }
      return { result: { data: structuredClone(basis), replay: false }, event: { type: "region_basis", basis } };
    });
  }

  private readCheckInputs(value: unknown): { id: string; mappingId: string; inputs: CheckPageInput[] } {
    const row = object(value, "migration", ["id", "mapping", "from", "to", "pages", "fragments"]);
    const mappingId = id(row.mapping, "migration.mapping");
    const mapping = this.mappings.get(mappingId) ?? missing("未登记该双版式映射");
    const from = getLayout(this.layouts, readRef(row.from));
    const to = getLayout(this.layouts, readRef(row.to));
    if (mapping.from.id !== from.id || mapping.from.revision !== from.revision
        || mapping.to.id !== to.id || mapping.to.revision !== to.revision) {
      reject("迁移请求的版式引用与映射不一致");
    }
    const fragmentRows = row.fragments === undefined ? [] : (
      Array.isArray(row.fragments) ? row.fragments : reject("migration.fragments 应为数组"));
    const fragments = fragmentRows.map(item => readFragment(item, this.regionBases));
    const inputs: CheckPageInput[] = list(row.pages, "migration.pages", 1, 32).map((item, index) => {
      const path = `migration.pages[${index}]`;
      const entry = object(item, path, ["run", "page", "source"]);
      return {
        run: entry.run === undefined || entry.run === null ? null : id(entry.run, `${path}.run`),
        page: readPage(entry.page, `${path}.page`),
        source: entry.source === undefined || entry.source === null
          ? null
          : readPage(entry.source, `${path}.source`),
        fragments,
      };
    });
    return { id: id(row.id, "migration.id"), mappingId, inputs };
  }

  submitMigration(value: unknown): Registration<MigrationQualification> {
    this.refresh();
    const { id: qualificationId, mappingId, inputs } = this.readCheckInputs(value);
    return this.transact<Registration<MigrationQualification>>(() => {
      const current = this.migrations.get(qualificationId);
      if (current) {
        return { result: { data: structuredClone(current), replay: true } };
      }
      const mapping = this.mappings.get(mappingId)!;
      const from = getLayout(this.layouts, mapping.from);
      const to = getLayout(this.layouts, mapping.to);
      const qualification = qualifyMigration(qualificationId, from, to, mapping, inputs, {
        runs: this.runs,
        bases: this.regionBases,
        reviews: this.reviews,
        budgetVisits: this.budget.visits,
      });
      return {
        result: { data: structuredClone(qualification), replay: false },
        event: { type: "migration", qualification },
      };
    });
  }

  migration(qualificationId: string): MigrationQualification {
    this.refresh();
    const result = this.migrations.get(id(qualificationId, "migration"));
    if (!result) {
      missing("未找到该迁移资格");
    }
    return structuredClone(result);
  }

  checkForm(qualificationId: string, params: URLSearchParams): { covered: boolean; form: string } {
    this.refresh();
    const qualification = this.migrations.get(id(qualificationId, "migration"))
      ?? missing("未找到该迁移资格");
    const number = (name: string) => {
      const text = params.get(name);
      if (!text || !/^-?\d+$/.test(text)) {
        reject(`form.${name} 应为整数`);
      }
      return Number(text);
    };
    const page = {
      width: integer(number("width"), "form.width", 1, 1024),
      height: integer(number("height"), "form.height", 1, 1024),
      dx: integer(number("dx"), "form.dx", -32, 32),
      dy: integer(number("dy"), "form.dy", -32, 32),
    };
    const form = `${page.width}x${page.height}@${page.dx},${page.dy}`;
    return { covered: formCovered(qualification, page), form };
  }

  rerunMigration(value: unknown): { matches: boolean; impact: string[] } {
    this.refresh();
    const { id: qualificationId, inputs } = this.readCheckInputs(value);
    const previous = this.migrations.get(qualificationId) ?? missing("未找到该迁移资格");
    const mapping = this.mappings.get(previous.mapping)!;
    const from = getLayout(this.layouts, mapping.from);
    const to = getLayout(this.layouts, mapping.to);
    const rebuilt = qualifyMigration(qualificationId, from, to, mapping, inputs, {
      runs: this.runs,
      bases: this.regionBases,
      reviews: this.reviews,
      budgetVisits: this.budget.visits,
    });
    return {
      matches: rebuilt.certificate === previous.certificate,
      impact: impactSurface(previous.report, rebuilt.report),
    };
  }
}
