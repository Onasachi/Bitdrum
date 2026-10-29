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

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
