import {
  SubscriptionRequest,
  SubscriptionResult,
  VersionDiff,
  VersionDiffSubscriber,
} from "./versioning.js";

import { GeneralRequestData } from "./request-data.js";
import { GeneralResponseData } from "./response-data.js";
import { GeneralRestApiHandler } from "./rest-api-handler.js";
import { ServerError } from "./error.js";

export type WebSocketClientMessage =
  WebSocketClientRequestDataMessage | WebSocketClientSubscriptionRequestMessage;

export type WebSocketClientRequestDataMessage = {
  reqData: GeneralRequestData;
  tag: string;
};

export type WebSocketClientSubscriptionRequestMessage = {
  subscription: SubscriptionRequest;
  tag: string;
};

export type WebSocketServerMessage =
  | WebSocketServerResponseDataMessage
  | WebSocketServerVersionDiffMessage
  | WebSocketServerSubscriptionResultMessage
  | WebSocketServerErrorMessage;

export type WebSocketServerResponseDataMessage = {
  resData: GeneralResponseData;
  tag: string;
};

export type WebSocketServerVersionDiffMessage = {
  versionDiff: VersionDiff;
};

export type WebSocketServerSubscriptionResultMessage = {
  subscriptionResult: SubscriptionResult;
  tag: string;
};

export type WebSocketServerErrorMessage = {
  error: ServerError;
  tag: string | null;
};

export type WebSocketServerParams = {
  restApiHandler: GeneralRestApiHandler;
  versionDiffSubscriber?: VersionDiffSubscriber;
};
