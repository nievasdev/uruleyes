/**
 * Public pagination (pagination.ts): how `page` and `pageSize` are read, and the envelope every
 * paginated endpoint answers with (R-27, R-64, R-70, R-71). Characterization of the current
 * behavior, quirks included: `pageSize=0` falls back to the default while a negative one is 1.
 */
import { describe, it, expect } from "vitest";
import { parsePagination, paginated } from "../api/pagination";

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;
const SOME_PAGE_SIZE = 50;
const SECOND_PAGE = 2;
const ONE_FULL_PAGE_AND_A_BIT = 41;
const EXACTLY_TWO_PAGES = 40;
const THREE = 3;

describe("parsePagination", () => {
  it("defaults to the first page of 20", () => {
    expect(parsePagination({})).toEqual({ page: 1, pageSize: DEFAULT_PAGE_SIZE });
  });

  it("reads the page and page size it is given", () => {
    expect(parsePagination({ page: "2", pageSize: "50" })).toEqual({ page: SECOND_PAGE, pageSize: SOME_PAGE_SIZE });
  });

  it.each([
    { description: "zero", page: "0" },
    { description: "negative", page: "-3" },
    { description: "not a number", page: "abc" },
  ])("uses page 1 when the page is $description", ({ page }) => {
    expect(parsePagination({ page }).page).toBe(1);
  });

  it("reads the integer part of a decimal page", () => {
    expect(parsePagination({ page: "2.7" }).page).toBe(SECOND_PAGE);
  });

  it("caps the page size at 100", () => {
    expect(parsePagination({ pageSize: "500" }).pageSize).toBe(MAX_PAGE_SIZE);
  });

  it("keeps a page size of exactly 100", () => {
    expect(parsePagination({ pageSize: "100" }).pageSize).toBe(MAX_PAGE_SIZE);
  });

  it.each([
    { description: "not a number", pageSize: "abc" },
    { description: "zero", pageSize: "0" },
  ])("uses the default page size when it is $description", ({ pageSize }) => {
    expect(parsePagination({ pageSize }).pageSize).toBe(DEFAULT_PAGE_SIZE);
  });

  it("uses a page size of 1 when it is negative", () => {
    expect(parsePagination({ pageSize: "-5" }).pageSize).toBe(1);
  });

  it("keeps a page size of 1", () => {
    expect(parsePagination({ pageSize: "1" }).pageSize).toBe(1);
  });
});

describe("paginated", () => {
  const data = ["a", "b"];

  it("wraps the rows with the page, the page size and the total", () => {
    expect(paginated({ data, total: ONE_FULL_PAGE_AND_A_BIT, page: SECOND_PAGE, pageSize: DEFAULT_PAGE_SIZE })).toEqual({
      data,
      page: SECOND_PAGE,
      pageSize: DEFAULT_PAGE_SIZE,
      total: ONE_FULL_PAGE_AND_A_BIT,
      totalPages: THREE,
    });
  });

  it("counts a partial last page", () => {
    expect(paginated({ data, total: ONE_FULL_PAGE_AND_A_BIT, page: 1, pageSize: DEFAULT_PAGE_SIZE }).totalPages).toBe(THREE);
  });

  it("does not add a page when the total fills the last one exactly", () => {
    expect(paginated({ data, total: EXACTLY_TWO_PAGES, page: 1, pageSize: DEFAULT_PAGE_SIZE }).totalPages).toBe(SECOND_PAGE);
  });

  it("says there is one page even when there are no rows", () => {
    expect(paginated({ data: [], total: 0, page: 1, pageSize: DEFAULT_PAGE_SIZE }).totalPages).toBe(1);
  });
});
