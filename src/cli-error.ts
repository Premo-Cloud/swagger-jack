import { inspect } from 'util';

/** A CLI's own advice for an error it recognizes (see `CliOptions.errorHint`). */
export type ErrorHint = (error: unknown) => string | undefined;

/**
 * What the generated client throws for a failed API response: the status and the
 * response body as text. When the client's session refresh fails, it throws an
 * Error carrying these fields, with the refresh failure as `cause`.
 */
export interface ApiError {
    status: number;
    body: unknown;
    cause?: unknown;
}

/**
 * Whether `error` is a failed API response (see `ApiError`). Use it to narrow the
 * `unknown` an `ErrorHint` gets:
 *
 *     errorHint: error => isApiError(error) && error.status === 503 ? 'The API is down for maintenance.' : undefined
 *
 * A fetch `Response` also has a numeric `status` and a `body`, but isn't one.
 */
export function isApiError(error: unknown): error is ApiError {
    if (typeof error !== 'object' || error === null) return false;

    if (typeof Response !== 'undefined' && error instanceof Response) return false;

    return typeof (error as { status?: unknown }).status === 'number' && 'body' in error;
}

/**
 * Whether `APIJACK_DEBUG` asks for the runtime's own uncaught-error dump. Any value
 * turns it on except an empty one, `0` and `false`, so `APIJACK_DEBUG=0` is off.
 */
export function debugErrorsEnabled(env: Record<string, string | undefined> = process.env): boolean {
    const value = env.APIJACK_DEBUG;

    if (value === undefined) return false;

    return !['', '0', 'false'].includes(value.trim().toLowerCase());
}

function parseBody(body: unknown): unknown {
    if (typeof body !== 'string') return body;

    try {
        return JSON.parse(body);
    } catch {
        return body;
    }
}

/** A thrown value that isn't an Error, as text: JSON when it has any, else what the runtime would print. */
function describe(value: unknown): string {
    if (typeof value !== 'object' || value === null) return String(value);

    try {
        return JSON.stringify(value) ?? inspect(value);
    } catch {
        return inspect(value);
    }
}

/**
 * Why a session refresh failed, for the JSON report:
 * - an API error as `{ status, body }`, its body parsed like the top-level one
 * - a fetch Response as its status line and URL (its body can't be read here)
 * - any other Error as its message, a string as is
 * - any other value as itself when it serializes to JSON, else described as text
 */
function causeValue(cause: unknown): unknown {
    if (cause === undefined || cause === null || cause === '') return undefined;

    let value: unknown = cause;

    if (isApiError(cause)) {
        value = { status: cause.status, body: parseBody(cause.body) };
    } else if (typeof Response !== 'undefined' && cause instanceof Response) {
        value = {
            status: cause.status,
            ...(cause.statusText ? { statusText: cause.statusText } : {}),
            ...(cause.url ? { url: cause.url } : {}),
        };
    } else if (cause instanceof Error) {
        return cause.message || cause.name;
    }

    try {
        if (JSON.stringify(value) !== undefined) return value;
    } catch {
        // Circular or BigInt: described below.
    }

    return inspect(cause);
}

/** A hint is advice, never a second failure: one that throws or isn't a string is dropped. */
function hintFor(error: unknown, errorHint?: ErrorHint): string | undefined {
    try {
        const hint = errorHint?.(error);

        return typeof hint === 'string' && hint !== '' ? hint : undefined;
    } catch {
        return undefined;
    }
}

/**
 * What the CLI prints on stderr when a command fails. A failed API response (the
 * generated client throws `{ status, body }`) becomes one JSON object with the body
 * parsed, so a script or agent can read it; anything else is `error: <message>`.
 * Never throws: whatever was thrown, something readable comes back.
 */
export function formatCliError(error: unknown, errorHint?: ErrorHint): string {
    const hint = hintFor(error, errorHint);

    if (isApiError(error)) {
        // The client's refresh-failure error carries the reason the refresh failed.
        const cause = causeValue(error.cause);
        const report = (body: unknown) =>
            JSON.stringify({ status: error.status, body, ...(cause !== undefined ? { cause } : {}), ...(hint ? { hint } : {}) }, null, 2);

        try {
            return report(parseBody(error.body));
        } catch {
            // Not serializable (circular, BigInt): show it the way the runtime would.
            return report(inspect(error.body));
        }
    }

    // A thrown fetch Response is a failed response too, so it is reported as JSON. Its
    // body is a stream that can't be read here; the status line and URL stand in.
    if (typeof Response !== 'undefined' && error instanceof Response) {
        return JSON.stringify({
            status: error.status,
            ...(error.statusText ? { statusText: error.statusText } : {}),
            ...(error.url ? { url: error.url } : {}),
            ...(hint ? { hint } : {}),
        }, null, 2);
    }

    const fields = (typeof error === 'object' && error !== null ? error : {}) as Record<string, unknown>;

    let message: string;

    if (error instanceof Error) message = error.message || error.name;
    else if (typeof fields.message === 'string' && fields.message !== '') message = fields.message;
    else message = describe(error);

    // Bun's fetch reports the URL it could not reach as `path`, which its message leaves out.
    const where = typeof fields.path === 'string' && !message.includes(fields.path) ? ` (${fields.path})` : '';

    return `error: ${message}${where}${hint ? `\nhint: ${hint}` : ''}`;
}
