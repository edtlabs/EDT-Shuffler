/** An error with an HTTP status and a stable machine-readable code. */
export class HttpError extends Error {
  constructor(status, code, message, details = null) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (message, code = 'bad_request', details) => new HttpError(400, code, message, details);
export const unauthorized = (message = 'Sign in first.', code = 'not_signed_in') => new HttpError(401, code, message);
export const forbidden = (message, code = 'forbidden') => new HttpError(403, code, message);
export const notFound = (message = 'Not found.', code = 'not_found') => new HttpError(404, code, message);
export const conflict = (message, code = 'conflict', details) => new HttpError(409, code, message, details);
