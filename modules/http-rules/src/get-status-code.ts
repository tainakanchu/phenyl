import { GeneralResponseData, ServerError } from "@phenylene/interfaces";
const CREATED_TYPES: string[] = [
  "insertOne",
  "insertMulti",
  "insertAndGet",
  "insertAndGetMulti",
];

export default function getStatusCode(resData: GeneralResponseData): number {
  if (resData.type === "error") {
    return getErrorStatusCode(resData.payload);
  }

  // Every insert method creates entities: 201 Created. ("insert" is not a
  // response type: before the D35 fix, insertOne / insertMulti got 200.)
  if (CREATED_TYPES.includes(resData.type)) {
    return 201;
  }

  return 200;
}

function getErrorStatusCode(error: ServerError): number {
  switch (error.type) {
    case "BadRequest":
      return 400;

    case "Unauthorized":
      return 401;

    case "Forbidden":
      return 403;

    case "NotFound":
      return 404;

    case "InternalServer":
    default:
      return 500;
  }
}
