import { ContractError, digest, id, integer, list, object, reject } from "../contract.js";
import { checkAlignment, pageEvidenceKey } from "../operator/layout.js";
import type { Layout, Page, Rect } from "../operator/layout.js";

/**
 * 区域依据把调用方保管的原图固定成可按窗口核验的来源。
 * 只有整页输入摘要、没有区域依据的旧批次，可以补交原图建立依据；
 * 从未建立区域依据时，散片不能推定任何来源。
 */

export interface RegionBasis {
  /** pageEvidenceKey 与可选批次/页面身份共同确定来源，改名不影响同一张量。 */
  pageKey: string;
  layout: { id: string; revision: number };
  run: string | null;
  page: string;
  width: number;
  height: number;
  dx: number;
  dy: number;
  digest: string;
}

export interface Fragment {
  pageKey: string;
  rect: Rect;
  dx: number;
  dy: number;
  /** 按行展开、与 rect 等大的 logit；null 表示该像素显式缺测。 */
  logits: (number | null)[];
}

export function basisKey(basis: Pick<RegionBasis, "pageKey" | "layout">): string {
  return `${basis.layout.id}:${basis.layout.revision}:${basis.pageKey}`;
}

export function buildBasis(page: Page, layout: Layout, run: string | null): RegionBasis {
  checkAlignment(layout, page);
  const body = {
    pageKey: pageEvidenceKey(page),
    layout: { id: layout.id, revision: layout.revision },
    run,
    page: page.id,
    width: page.width,
    height: page.height,
    dx: page.dx,
    dy: page.dy,
  };
  return { ...body, digest: digest(body) };
}

function readRect(value: unknown, path: string, width: number, height: number): Rect {
  const row = object(value, path, ["x0", "y0", "x1", "y1"]);
  const x0 = integer(row.x0, path + ".x0", 0, width - 1);
  const y0 = integer(row.y0, path + ".y0", 0, height - 1);
  return {
    x0,
    y0,
    x1: integer(row.x1, path + ".x1", x0 + 1, width),
    y1: integer(row.y1, path + ".y1", y0 + 1, height),
  };
}

/**
 * 散片必须能落到一张已登记的区域依据上，且声明的偏移与依据一致。
 * 来源无法确认时直接拒收，而不是据此推定整页。
 */
export function readFragment(value: unknown, bases: ReadonlyMap<string, RegionBasis>): Fragment {
  const row = object(value, "fragment", ["pageKey", "rect", "dx", "dy", "logits"]);
  const pageKey = id(row.pageKey, "fragment.pageKey");
  const basis = [...bases.values()].find(item => item.pageKey === pageKey);
  if (!basis) {
    throw new ContractError(
      "unknown_region_basis",
      "散片对应的原图没有区域依据，不能从散片推定来源",
      422,
    );
  }
  const dx = integer(row.dx, "fragment.dx", -32, 32);
  const dy = integer(row.dy, "fragment.dy", -32, 32);
  if (dx !== basis.dx || dy !== basis.dy) {
    reject("散片的页面偏移与区域依据不一致");
  }
  const rect = readRect(row.rect, "fragment.rect", basis.width, basis.height);
  const size = (rect.x1 - rect.x0) * (rect.y1 - rect.y0);
  const logits = list(row.logits, "fragment.logits", size, size).map((sample, index) => (
    sample === null ? null : Math.fround(
      typeof sample === "number" && Number.isFinite(sample) && sample >= -32 && sample <= 32
        ? sample
        : (reject(`fragment.logits[${index}] 超出 [-32,32]`) as never),
    )
  ));
  return { pageKey, rect, dx, dy, logits };
}

/**
 * 从整页原图切出窗口所需的散片；用于测试和把变化边缘回传给调用方。
 */
export function sliceFragment(page: Page, rect: Rect): Fragment {
  const logits: (number | null)[] = [];
  for (let y = rect.y0; y < rect.y1; y++) {
    for (let x = rect.x0; x < rect.x1; x++) {
      logits.push(page.logits[y * page.width + x]);
    }
  }
  return {
    pageKey: pageEvidenceKey(page),
    rect: { ...rect },
    dx: page.dx,
    dy: page.dy,
    logits,
  };
}

export function fragmentValue(fragment: Fragment, x: number, y: number): number | null {
  const index = (y - fragment.rect.y0) * (fragment.rect.x1 - fragment.rect.x0)
    + (x - fragment.rect.x0);
  return fragment.logits[index];
}

export function coversPoint(fragment: Fragment, x: number, y: number): boolean {
  return x >= fragment.rect.x0 && x < fragment.rect.x1
    && y >= fragment.rect.y0 && y < fragment.rect.y1;
}
