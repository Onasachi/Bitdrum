/**
 * An error whose message is safe and useful to show the agent verbatim.
 * Anything else is reported as an internal error.
 */
export class UserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserError";
  }
}

/** The human's prompt ended because a newer request of the same kind took its place. */
export const REPLACED_MESSAGE = "A newer quote for the same thing replaced this one on the Bitdrum page, so it wasn't approved. Nothing was sent.";

/** A passkey prompt a newer request replaced (`Prompt.replaces`). Nothing was approved. */
export function replacedError(err: unknown): UserError | undefined {
  return err instanceof Error && err.name === "PasskeyReplacedError" ? new UserError(REPLACED_MESSAGE) : undefined;
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
