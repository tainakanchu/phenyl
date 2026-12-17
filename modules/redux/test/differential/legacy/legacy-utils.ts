/**
 * FROZEN COPY of modules/redux/src/utils.ts at v4.2.0 (commit 3cbcd16),
 * the oracle of test/differential/legacy-vs-core.test.ts. Do not edit: it must
 * not follow later changes of src/ (only the import paths were changed).
 */
import deepStrictEqual from "fast-deep-equal";
export function removeOne(arr: Array<any>, element: any): Array<any> {
  let idx = arr.length - 1;

  for (const el of arr.slice().reverse()) {
    if (deepStrictEqual(el, element)) {
      break;
    }

    idx--;
  }

  if (idx < 0) {
    return arr;
  }

  const ret = arr.slice();
  ret.splice(idx, 1);
  return ret;
}
