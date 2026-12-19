/* eslint-disable @typescript-eslint/no-unused-vars -- parameters exist only to declare their types */
import {
  AuthenticationResult,
  CustomCommand,
  CustomCommandDefinition,
  CustomQuery,
  CustomQueryDefinition,
  EntityDefinition,
  EntityRequestData,
  LoginCommand,
  Session,
  UserDefinition,
} from "../src";
import { IsExtends, assertType } from "./helpers";

/**
 * Tests that definitions with specific (narrower) parameter and result types
 * still implement the general definition interfaces.
 *
 * Each class is checked twice: by `implements` and by an explicit
 * `IsExtends` assertion on its instance type.
 */
{
  type Credentials = { email: string; password: string };

  class MemberDefinition implements UserDefinition {
    async authenticate(loginCommand: LoginCommand<"member", Credentials>) {
      const { entityName, credentials } = loginCommand;

      const ret = {
        preSession: {
          entityName,
          expiredAt: "",
          userId: credentials.email,
          externalId: "",
          ttl: 12345,
        },
        user: { id: "bar", name: "John", age: 23 },
        versionId: "foo",
      };
      return ret;
    }
  }
  assertType<IsExtends<MemberDefinition, UserDefinition>>();

  /**
   * A user definition whose `authenticate` returns an explicitly typed
   * AuthenticationResult.
   */
  {
    type MemberResponse = { id: string; name: string; age: number };
    type MemberSessionValue = { externalId: string; ttl: number };

    class MemberDefinitionWithResultType implements UserDefinition {
      async authenticate(loginCommand: LoginCommand<"member", Credentials>) {
        const { entityName, credentials } = loginCommand;

        const ret: AuthenticationResult<
          "member",
          MemberResponse,
          MemberSessionValue
        > = {
          preSession: {
            entityName,
            expiredAt: "",
            userId: credentials.email,
            externalId: "",
            ttl: 12345,
          },
          user: { id: "bar", name: "John", age: 23 },
          versionId: "foo",
        };
        return ret;
      }
    }
    assertType<IsExtends<MemberDefinitionWithResultType, UserDefinition>>();
  }

  /**
   * Entity definitions, with and without optional methods.
   */
  {
    class MessageDefinition implements EntityDefinition {}
    assertType<IsExtends<MessageDefinition, EntityDefinition>>();

    type MedicalRecord = { id: string; body: string; createdAt: string };

    class MedicalRecordDefinition implements EntityDefinition {
      async normalize(
        reqData: EntityRequestData<"medicalRecord", MedicalRecord>,
        _session?: Session
      ) {
        return reqData;
      }
    }
    assertType<IsExtends<MedicalRecordDefinition, EntityDefinition>>();
  }

  /**
   * Custom query and custom command definitions.
   */
  {
    type CountMessagesOfMemberParams = { memberId: string };
    type CountMessagesOfMemberResult = { count: number };
    class CountMessagesOfMemberDefinition implements CustomQueryDefinition {
      async execute(
        _query: CustomQuery<
          "countMessagesOfMember",
          CountMessagesOfMemberParams
        >
      ) {
        return {
          result: { count: 3 } as CountMessagesOfMemberResult,
        };
      }
    }
    assertType<
      IsExtends<CountMessagesOfMemberDefinition, CustomQueryDefinition>
    >();

    type RegisterParams = { name: string };
    type RegisterResult = { ok: 1 };

    class RegisterDefinition implements CustomCommandDefinition {
      async execute(_command: CustomCommand<"register", RegisterParams>) {
        return {
          result: { ok: 1 } as RegisterResult,
        };
      }
    }
    assertType<IsExtends<RegisterDefinition, CustomCommandDefinition>>();
  }
}
