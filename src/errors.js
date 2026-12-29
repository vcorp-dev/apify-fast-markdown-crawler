export class CrawlerError extends Error {
  /**
   * @param {string} message
   * @param {string} code
   * @param {number} statusCode
   * @param {Record<string, any>} [details]
   */
  constructor(message, code = 'INTERNAL_ERROR', statusCode = 500, details = undefined) {
    super(message);
    this.name = this.constructor.name;
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }

  toJSON() {
    return {
      error: {
        code: this.code,
        status: this.statusCode,
        message: this.message,
        ...(this.details ? { details: this.details } : {}),
      },
    };
  }
}

export class ValidationError extends CrawlerError {
  constructor(message, details) {
    super(message, 'VALIDATION_ERROR', 400, details);
  }
}

export class SsrfBlockedError extends CrawlerError {
  constructor(message, details) {
    super(message, 'SSRF_BLOCKED', 403, details);
  }
}

export class FetchError extends CrawlerError {
  constructor(message, statusCode = 502, details) {
    super(message, 'FETCH_ERROR', statusCode, details);
  }
}

export class PayloadTooLargeError extends CrawlerError {
  constructor(message, details) {
    super(message, 'PAYLOAD_TOO_LARGE', 413, details);
  }
}

export class PaymentRequiredError extends CrawlerError {
  constructor(message, details) {
    super(message, 'PAYMENT_REQUIRED', 402, details);
  }
}

export class UnauthorizedError extends CrawlerError {
  constructor(message) {
    super(message, 'UNAUTHORIZED', 401);
  }
}
