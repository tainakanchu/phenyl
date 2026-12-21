import {
  EncodedHttpResponse,
  GeneralResponseData,
} from "@phenylene/interfaces";

import getStatusCode from "./get-status-code.js";

export default function encodeResponse(
  responseData: GeneralResponseData
): EncodedHttpResponse {
  const json = JSON.stringify(responseData);
  return {
    body: json,
    headers: {
      "content-type": "application/json",
      "content-length": byteLength(json).toString(),
    },
    statusCode: getStatusCode(responseData),
  };
}

function byteLength(str: string): number {
  return encodeURIComponent(str).replace(/%../g, "x").length;
}
