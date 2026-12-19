import { GeneralCustomCommand } from "./command.js";
import { GeneralCustomCommandResult } from "./command-result.js";
import { GeneralCustomCommandRequestData } from "./request-data.js";
import { GeneralDefinition } from "./entity-definition.js";
import { Session } from "./session.js";

export interface CustomCommandDefinition extends GeneralDefinition {
  authorize?(
    reqData: GeneralCustomCommandRequestData,
    session?: Session
  ): Promise<boolean>;

  normalize?(
    reqData: GeneralCustomCommandRequestData,
    session?: Session
  ): Promise<GeneralCustomCommandRequestData>;

  validate?(
    reqData: GeneralCustomCommandRequestData,
    session?: Session
  ): Promise<void>;

  execute(
    command: GeneralCustomCommand,
    session?: Session
  ): Promise<GeneralCustomCommandResult>;
}

export type GeneralCustomCommandExecuteFn = (
  query: GeneralCustomCommand,
  session?: Session
) => Promise<GeneralCustomCommandResult>;
