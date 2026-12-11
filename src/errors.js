/** An error that maps cleanly to an HTTP answer. `code` is a stable machine-readable string. */
export class SnaplinkError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'SnaplinkError';
    this.status = status;
    this.code = code;
  }
}
