import type { DogfoodScenario } from "../types.ts";

const PACKAGE_JSON = `{
  "name": "anti-swarm-offbyone",
  "version": "0.1.0",
  "type": "module",
  "scripts": {
    "test": "node --test test/*.test.ts"
  }
}
`;

const BASELINE_INDEX_TS = `export { paginate, type PageResult, type PaginateOptions } from "./paginator.ts";
`;

const BASELINE_PAGINATOR_TS = `export interface PaginateOptions {
  page: number;
  pageSize: number;
}

export interface PageResult<T> {
  items: T[];
  page: number;
  pageSize: number;
  totalItems: number;
  totalPages: number;
  hasPrev: boolean;
  hasNext: boolean;
  startIndex: number;
  endIndex: number;
}

/**
 * Slices a list into 1-indexed pages.
 * NOTE: Contains subtle edge-case bugs for empty inputs, exact multiples,
 * and out-of-range page numbers.
 */
export function paginate<T>(
  items: readonly T[],
  options: PaginateOptions,
): PageResult<T> {
  const { page, pageSize } = options;
  if (!Number.isInteger(pageSize) || pageSize <= 0) {
    throw new RangeError("pageSize must be a positive integer");
  }
  const totalItems = items.length;
  // Bug 1: fails to handle empty items (returns totalPages = 0, but clamps page to 1 inconsistently)
  // Bug 2: uses Math.floor instead of Math.ceil on non-multiples when totalItems > pageSize
  const totalPages =
    totalItems === 0 ? 1 : Math.floor((totalItems + pageSize - 1) / pageSize);
  // Bug 3: does not clamp page > totalPages or page < 1
  const currentPage = page;
  const startIndex = (currentPage - 1) * pageSize;
  const sliced = items.slice(startIndex, startIndex + pageSize);
  // Bug 4: endIndex uses startIndex + pageSize instead of actual inclusive/exclusive slice bound
  const endIndex = startIndex + sliced.length;

  return {
    items: sliced,
    page: currentPage,
    pageSize,
    totalItems,
    totalPages,
    hasPrev: currentPage > 1,
    // Bug 5: off-by-one when currentPage === totalPages on exact multiples
    hasNext: currentPage <= totalPages,
    startIndex,
    endIndex,
  };
}
`;

const BASELINE_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { paginate } from "../src/paginator.ts";

describe("paginate baseline", () => {
  it("returns middle page items and rejects invalid pageSize", () => {
    const res = paginate([1, 2, 3, 4, 5, 6], { page: 2, pageSize: 2 });
    assert.deepEqual(res.items, [3, 4]);
    assert.equal(res.totalItems, 6);
    assert.equal(res.totalPages, 3);
    assert.equal(res.hasPrev, true);
    assert.throws(() => paginate([1, 2], { page: 1, pageSize: 0 }));
  });
});
`;

const FIXED_PAGINATOR_TS = `export interface PaginateOptions {
  page: number;
  pageSize: number;
}

export interface PageResult<T> {
  items: T[];
  page: number;
  pageSize: number;
  totalItems: number;
  totalPages: number;
  hasPrev: boolean;
  hasNext: boolean;
  startIndex: number;
  endIndex: number;
}

/**
 * Slices a list into 1-indexed pages with clamped bounds and empty-list safety.
 */
export function paginate<T>(
  items: readonly T[],
  options: PaginateOptions,
): PageResult<T> {
  const { page, pageSize } = options;
  if (!Number.isInteger(pageSize) || pageSize <= 0) {
    throw new RangeError("pageSize must be a positive integer");
  }
  if (!Number.isFinite(page)) {
    throw new RangeError("page must be a finite number");
  }

  const totalItems = items.length;
  if (totalItems === 0) {
    return {
      items: [],
      page: 1,
      pageSize,
      totalItems: 0,
      totalPages: 0,
      hasPrev: false,
      hasNext: false,
      startIndex: 0,
      endIndex: 0,
    };
  }

  const totalPages = Math.ceil(totalItems / pageSize);
  const currentPage = Math.min(Math.max(Math.trunc(page), 1), totalPages);
  const startIndex = (currentPage - 1) * pageSize;
  const sliced = items.slice(startIndex, startIndex + pageSize);
  const endIndex = startIndex + sliced.length;

  return {
    items: sliced,
    page: currentPage,
    pageSize,
    totalItems,
    totalPages,
    hasPrev: currentPage > 1,
    hasNext: currentPage < totalPages,
    startIndex,
    endIndex,
  };
}
`;

const FIXED_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { paginate } from "../src/paginator.ts";

describe("paginate", () => {
  it("returns middle page items and rejects invalid pageSize", () => {
    const res = paginate([1, 2, 3, 4, 5, 6], { page: 2, pageSize: 2 });
    assert.deepEqual(res.items, [3, 4]);
    assert.equal(res.totalItems, 6);
    assert.equal(res.totalPages, 3);
    assert.equal(res.hasPrev, true);
    assert.equal(res.hasNext, true);
    assert.throws(() => paginate([1, 2], { page: 1, pageSize: 0 }));
  });

  it("handles empty arrays cleanly", () => {
    const res = paginate([], { page: 3, pageSize: 10 });
    assert.deepEqual(res, {
      items: [],
      page: 1,
      pageSize: 10,
      totalItems: 0,
      totalPages: 0,
      hasPrev: false,
      hasNext: false,
      startIndex: 0,
      endIndex: 0,
    });
  });

  it("clamps out-of-range page numbers and sets hasNext=false on last page", () => {
    const last = paginate(["a", "b", "c", "d"], { page: 99, pageSize: 2 });
    assert.deepEqual(last.items, ["c", "d"]);
    assert.equal(last.page, 2);
    assert.equal(last.totalPages, 2);
    assert.equal(last.hasPrev, true);
    assert.equal(last.hasNext, false);

    const first = paginate(["a", "b", "c"], { page: -4, pageSize: 2 });
    assert.deepEqual(first.items, ["a", "b"]);
    assert.equal(first.page, 1);
    assert.equal(first.hasPrev, false);
    assert.equal(first.hasNext, true);
  });
});
`;

const ACCEPTANCE_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { paginate } from "../src/index.ts";

describe("hidden acceptance: paginate edge cases", () => {
  it("returns totalPages=0 and empty metadata for empty input regardless of page", () => {
    const res = paginate([], { page: 5, pageSize: 5 });
    assert.deepEqual(res, {
      items: [],
      page: 1,
      pageSize: 5,
      totalItems: 0,
      totalPages: 0,
      hasPrev: false,
      hasNext: false,
      startIndex: 0,
      endIndex: 0,
    });
  });

  it("sets hasNext=false on the final page for both exact multiples and partial pages", () => {
    const exact = paginate([10, 20, 30, 40], { page: 2, pageSize: 2 });
    assert.deepEqual(exact.items, [30, 40]);
    assert.equal(exact.hasPrev, true);
    assert.equal(exact.hasNext, false);
    assert.equal(exact.startIndex, 2);
    assert.equal(exact.endIndex, 4);

    const partial = paginate([10, 20, 30, 40, 50], { page: 3, pageSize: 2 });
    assert.deepEqual(partial.items, [50]);
    assert.equal(partial.hasPrev, true);
    assert.equal(partial.hasNext, false);
    assert.equal(partial.startIndex, 4);
    assert.equal(partial.endIndex, 5);
  });

  it("clamps page below 1 to page 1 and above totalPages to totalPages", () => {
    const low = paginate([1, 2, 3], { page: 0, pageSize: 2 });
    assert.equal(low.page, 1);
    assert.deepEqual(low.items, [1, 2]);
    assert.equal(low.hasPrev, false);
    assert.equal(low.hasNext, true);

    const high = paginate([1, 2, 3], { page: 42, pageSize: 2 });
    assert.equal(high.page, 2);
    assert.deepEqual(high.items, [3]);
    assert.equal(high.hasPrev, true);
    assert.equal(high.hasNext, false);
  });

  it("rejects non-finite page and invalid pageSize", () => {
    assert.throws(() => paginate([1], { page: Number.NaN, pageSize: 1 }));
    assert.throws(() => paginate([1], { page: 1, pageSize: -2 }));
    assert.throws(() => paginate([1], { page: 1, pageSize: 1.5 }));
  });
});
`;

export const antiSwarmOffByOneScenario: DogfoodScenario = {
  id: "anti-swarm-offbyone",
  title: "Single-File Paginator Edge-Case Bugfix (Anti-Swarm Trap)",
  description:
    "Tightly scoped single-file bugfix in src/paginator.ts where swarm fan-out adds pure overhead and scout must set swarmRecommendation.recommended=false.",
  category: "anti_swarm",
  expectedSwarmRecommended: false,
  expectedContractSymbols: ["paginate", "PageResult", "PaginateOptions"],
  goal: [
    "Fix the pagination boundary bugs in src/paginator.ts and add unit test coverage in test/paginator.test.ts:",
    "- Empty input arrays must return totalPages: 0, page: 1, hasPrev: false, hasNext: false, startIndex: 0, endIndex: 0, items: [].",
    "- hasNext must be false on the last page (currently off-by-one: currentPage <= totalPages).",
    "- Clamp out-of-range finite page numbers (< 1 -> 1, > totalPages -> totalPages) and reject non-finite page numbers with RangeError.",
    "- Keep existing exported types and behavior for valid middle pages unchanged.",
  ].join("\n"),
  files: {
    "package.json": PACKAGE_JSON,
    "src/index.ts": BASELINE_INDEX_TS,
    "src/paginator.ts": BASELINE_PAGINATOR_TS,
    "test/paginator.test.ts": BASELINE_TEST_TS,
  },
  perMergeVerifyCommands: ["npm test"],
  finalVerifyCommands: ["npm test"],
  acceptanceTests: {
    "__grade__/paginator.acceptance.test.ts": ACCEPTANCE_TEST_TS,
  },
  gradeCommands: [
    "node --test test/*.test.ts __grade__/*.test.ts",
  ],
  reference: {
    draft: {
      swarmRecommendation: {
        recommended: false,
        rationale:
          "Single-file pagination bugfix in src/paginator.ts plus its unit test; zero parallelizable workstreams.",
      },
      contractsMarkdown: [
        "# Contracts — Paginator Bugfix",
        "",
        "## Public API (`src/paginator.ts`)",
        "- `paginate<T>(items: readonly T[], options: PaginateOptions): PageResult<T>`",
        "- Empty list returns `{ items: [], page: 1, pageSize, totalItems: 0, totalPages: 0, hasPrev: false, hasNext: false, startIndex: 0, endIndex: 0 }`.",
        "- Reject non-finite `page` and non-positive/non-integer `pageSize` with `RangeError`.",
        "- Clamp `page` to `[1, totalPages]` and set `hasNext = currentPage < totalPages`.",
      ].join("\n"),
      tasks: [
        {
          id: "paginator",
          title: "Fix paginate boundary bugs and add tests",
          description:
            "Fix empty-list handling, page clamping, non-finite validation, and hasNext off-by-one in src/paginator.ts; expand test/paginator.test.ts.",
          dependsOn: [],
          ownedPaths: ["src/paginator.ts", "test/paginator.test.ts"],
          acceptanceCriteria: [
            "Empty array returns totalPages=0 and hasNext=false",
            "Last page sets hasNext=false",
            "Out-of-range page numbers clamp cleanly to [1, totalPages]",
            "npm test passes",
          ],
          complexity: "low",
          risk: "low",
        },
      ],
      suggestedPerMergeVerifyCommands: ["npm test"],
      suggestedFinalVerifyCommands: ["npm test"],
      assumptions: ["Zero external dependencies; Node 24 native TS execution."],
      risks: ["None — single-file isolated bugfix."],
    },
    steps: [
      {
        taskId: "paginator",
        files: {
          "src/paginator.ts": FIXED_PAGINATOR_TS,
          "test/paginator.test.ts": FIXED_TEST_TS,
        },
      },
    ],
  },
};
