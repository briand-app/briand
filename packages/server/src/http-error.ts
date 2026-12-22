export class TurnError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
