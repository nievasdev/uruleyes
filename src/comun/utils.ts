/**
 * utils.ts — what is left of the old grab-bag of helpers.
 *
 * Its HTTP helpers moved to http.ts and the Parliament id to src/ingesta/parliament-source-id.ts.
 * `log` is used by nobody: it is on knip's pending-decision list and is deleted (with this file)
 * only with the maintainer's OK.
 */

export function log(msg: string): void {
  console.log(msg);
}
