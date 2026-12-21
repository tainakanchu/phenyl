import powerCryptImport from "power-crypt";
import { createServerError } from "@phenylene/utils";

import { encryptPasswordInRequestData } from "./encrypt-password-in-request-data.js";
import {
  removePasswordFromResponseData,
  removePasswordFromResponseEntity,
} from "./remove-password-from-response-data.js";

import {
  UserDefinition,
  Session,
  GeneralAuthenticationResult,
  GeneralUserEntityRequestData,
  GeneralUserEntityResponseData,
  GeneralEntityClient,
  GeneralLoginCommand,
} from "@phenylene/interfaces";

import { EncryptFunction } from "./decls.js";

/**
 * power-crypt is CommonJS with `exports.default` (and `__esModule`): the
 * default import is the function in the CommonJS build, but the
 * `module.exports` object when Node.js loads the ES module build. Both
 * builds must hash passwords with the same function.
 */
const powerCrypt: EncryptFunction =
  typeof powerCryptImport === "function"
    ? powerCryptImport
    : (powerCryptImport as unknown as { default: EncryptFunction }).default;

export type StandardUserDefinitionParams = {
  entityClient: GeneralEntityClient;
  encrypt?: EncryptFunction;
  accountPropName?: string;
  passwordPropName?: string;
  ttl?: number;
};

export class StandardUserDefinition implements UserDefinition {
  entityClient: GeneralEntityClient;
  encrypt: EncryptFunction;
  accountPropName: string;
  passwordPropName: string;
  ttl: number;

  constructor(params: StandardUserDefinitionParams) {
    this.entityClient = params.entityClient;
    this.encrypt = params.encrypt || powerCrypt; // TODO: pass salt string to powerCrypt
    this.accountPropName = params.accountPropName || "account";
    this.passwordPropName = params.passwordPropName || "password";
    this.ttl = params.ttl || 60 * 60 * 24 * 365; // one year
  }

  async authenticate(
    loginCommand: GeneralLoginCommand
  ): Promise<GeneralAuthenticationResult> {
    const { accountPropName, passwordPropName, ttl } = this;
    const { credentials, entityName } = loginCommand;
    if (credentials == null) {
      throw createServerError(
        "Invalid credentials: No credentials found.",
        "Unauthorized"
      );
    }

    // The credentials come from the request and are not validated here.
    const account: string = (credentials as Record<string, string>)[
      accountPropName
    ];
    const password: string = (credentials as Record<string, string>)[
      passwordPropName
    ];

    if (!account) {
      throw createServerError(
        `Invalid credentials: the given account field "${accountPropName}" is empty.`,
        "Unauthorized"
      );
    }

    if (!password) {
      throw createServerError(
        `Invalid credentials: the given password field "${passwordPropName}" is empty.`,
        "Unauthorized"
      );
    }

    try {
      const result = await this.entityClient.findOne({
        entityName,
        where: {
          [accountPropName]: account,
          [passwordPropName]: this.encrypt(password),
        },
      });
      const user = removePasswordFromResponseEntity(
        result.entity,
        passwordPropName
      );
      const expiredAt = new Date(Date.now() + ttl * 1000).toISOString();
      const preSession = { expiredAt, entityName, userId: user.id };
      return { preSession, user, versionId: result.versionId };
    } catch (e: any) {
      throw createServerError(e.message, "Unauthorized");
    }
  }

  async wrapExecution(
    reqData: GeneralUserEntityRequestData,
    session: Session | undefined,
    executeFn: (
      reqData: GeneralUserEntityRequestData,
      session?: Session
    ) => Promise<GeneralUserEntityResponseData>
  ): Promise<GeneralUserEntityResponseData> {
    const newReqData = encryptPasswordInRequestData(
      reqData,
      this.passwordPropName,
      this.encrypt
    );
    const resData = await executeFn(newReqData, session);
    const newResData = removePasswordFromResponseData(
      resData,
      this.passwordPropName
    );
    return newResData;
  }
}
