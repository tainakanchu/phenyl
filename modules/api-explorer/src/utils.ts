export function shallowMap(
  obj: { [key: string]: any } | undefined | null,
  fn: (a: any, b: string, c: Object) => any
): Object {
  if (!obj) {
    return {};
  }

  const ret: { [key: string]: any } = {};

  for (let p in obj) {
    ret[p] = fn(obj[p], p, obj);
  }

  return ret;
}
