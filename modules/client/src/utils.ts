import deepStrictEqual from "fast-deep-equal";

/**
 * The index of the last element of `arr` deep-equal to `element`, or -1:
 * the element `removeOne` removes.
 */
export function lastIndexOfEqual(arr: Array<any>, element: any): number {
  for (let idx = arr.length - 1; idx >= 0; idx--) {
    if (deepStrictEqual(arr[idx], element)) return idx;
  }
  return -1;
}

/** A copy of `arr` without its element at `idx` (`arr` itself when -1). */
export function removeAt<T>(arr: Array<T>, idx: number): Array<T> {
  if (idx < 0) return arr;
  const ret = arr.slice();
  ret.splice(idx, 1);
  return ret;
}

/** Removes the last element of `arr` deep-equal to `element`. */
export function removeOne(arr: Array<any>, element: any): Array<any> {
  return removeAt(arr, lastIndexOfEqual(arr, element));
}
