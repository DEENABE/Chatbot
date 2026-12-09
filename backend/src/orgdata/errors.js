/**
 * Every failure the organization-data layer reports to a person. `message` is always written for
 * the person reading it (never a raw driver error, which can carry host names, SQL text or column
 * names); `status` is the HTTP status a route answers with.
 */
export class OrgDataError extends Error {
  constructor(message, { status = 400, code = 'ORG_DATA_ERROR' } = {}) {
    super(message);
    this.name = 'OrgDataError';
    this.status = status;
    this.code = code;
  }
}

export const configError = (message) =>
  new OrgDataError(`Organization data config: ${message}`, { status: 500, code: 'ORG_CONFIG' });
