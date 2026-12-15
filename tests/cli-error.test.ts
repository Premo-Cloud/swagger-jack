import { describe, test, expect } from 'bun:test';
import { debugErrorsEnabled, formatCliError, isApiError } from '../src/cli-error';

describe('formatCliError', () => {
    test('an API error is one JSON object with the response body parsed', () => {
        const out = formatCliError({ status: 500, body: '{"type":"ServerError","message":"boom"}' });

        expect(JSON.parse(out)).toEqual({ status: 500, body: { type: 'ServerError', message: 'boom' } });
    });

    test('an API error with a non-JSON body keeps the body as text', () => {
        const out = formatCliError({ status: 502, body: '<html>Bad Gateway</html>' });

        expect(JSON.parse(out)).toEqual({ status: 502, body: '<html>Bad Gateway</html>' });
    });

    test('an Error that carries a response is reported as an API error', () => {
        const err = Object.assign(new Error('Request failed with 401'), { status: 401, body: '{"status":"failed"}' });

        expect(JSON.parse(formatCliError(err))).toEqual({ status: 401, body: { status: 'failed' } });
    });

    test('any other Error is its message on one line, without a stack', () => {
        expect(formatCliError(new Error('Upload failed: 403'))).toBe('error: Upload failed: 403');
    });

    test('a failed connection names the URL that could not be reached', () => {
        const err = Object.assign(new TypeError('Unable to connect. Is the computer able to access the url?'), {
            code: 'ConnectionRefused',
            path: 'http://localhost:9999/pets',
        });

        expect(formatCliError(err))
            .toBe('error: Unable to connect. Is the computer able to access the url? (http://localhost:9999/pets)');
    });

    test('a path the message already names is not repeated', () => {
        const err = Object.assign(new Error("ENOENT: no such file or directory, scandir '/tmp/docs'"), {
            code: 'ENOENT',
            path: '/tmp/docs',
        });

        expect(formatCliError(err)).toBe("error: ENOENT: no such file or directory, scandir '/tmp/docs'");
    });

    test('a thrown non-Error is stringified', () => {
        expect(formatCliError('boom')).toBe('error: boom');
    });

    test('a hint joins an API error as a field, keeping the output one JSON object', () => {
        const out = formatCliError({ status: 500, body: '{"message":"no project selected"}' }, () => 'select a project first');

        expect(JSON.parse(out)).toEqual({ status: 500, body: { message: 'no project selected' }, hint: 'select a project first' });
    });

    test('a hint follows any other error on its own line', () => {
        expect(formatCliError(new Error('nope'), () => 'try again')).toBe('error: nope\nhint: try again');
    });

    test('a hint function that throws is ignored, so the real error is still reported', () => {
        const brokenHint = () => {
            throw new Error('hint broke');
        };

        expect(formatCliError(new Error('nope'), brokenHint)).toBe('error: nope');
    });

    test('a hint that is not a string is ignored', () => {
        const asyncHint = (() => Promise.resolve('later')) as unknown as () => string;

        expect(formatCliError(new Error('nope'), asyncHint)).toBe('error: nope');
    });

    test('a body that cannot be serialized is described instead of throwing', () => {
        const body: Record<string, unknown> = { id: 7 };
        body.self = body;

        const out = JSON.parse(formatCliError({ status: 500, body }));

        expect(out.status).toBe(500);
        expect(out.body).toContain('id: 7');
    });

    test('an Error that carries a response keeps the reason in its cause', () => {
        const err = Object.assign(new Error('Request failed with 401'), {
            status: 401,
            body: '{"status":"failed"}',
            cause: new Error('refresh failed: 403'),
        });

        expect(JSON.parse(formatCliError(err)))
            .toEqual({ status: 401, body: { status: 'failed' }, cause: 'refresh failed: 403' });
    });

    test('a thrown object with a message is reported by that message', () => {
        expect(formatCliError({ message: 'quota exceeded', code: 'E_QUOTA' })).toBe('error: quota exceeded');
    });

    test('a thrown object without a message is shown as JSON, not [object Object]', () => {
        expect(formatCliError({ status: 500 })).toBe('error: {"status":500}');
        expect(formatCliError({ status: '500', body: 'x' })).toBe('error: {"status":"500","body":"x"}');
    });

    test('an object with no prototype does not break the formatter', () => {
        expect(formatCliError(Object.create(null))).toBe('error: {}');
    });

    test('an Error with an empty message is reported by its name', () => {
        expect(formatCliError(new TypeError(''))).toBe('error: TypeError');
    });

    test('the hint callback sees the error exactly as it was thrown', () => {
        const thrown = { status: 401, body: 'raw' };
        const seen: unknown[] = [];

        formatCliError(thrown, (e) => {
            seen.push(e);

            return undefined;
        });

        expect(seen).toEqual([thrown]);
        expect(seen[0]).toBe(thrown);
    });
});

describe('formatCliError: what a refresh failure leaves in cause', () => {
    test('a string cause is kept as it is', () => {
        const err = Object.assign(new Error('Request failed with 401'), { status: 401, body: '', cause: 'session expired' });

        expect(JSON.parse(formatCliError(err)).cause).toBe('session expired');
    });

    test('an API error as the cause is kept as an object, not a string of JSON', () => {
        const err = Object.assign(new Error('Request failed with 401'), {
            status: 401,
            body: '',
            cause: { status: 403, body: 'forbidden' },
        });

        expect(JSON.parse(formatCliError(err)).cause).toEqual({ status: 403, body: 'forbidden' });
    });

    test('an API error as the cause has its body parsed, like the top-level one', () => {
        const err = Object.assign(new Error('Request failed with 401'), {
            status: 401,
            body: '',
            cause: { status: 403, body: '{"e":"x"}' },
        });

        expect(JSON.parse(formatCliError(err)).cause).toEqual({ status: 403, body: { e: 'x' } });
    });

    test('a fetch Response as the cause is its status line, not an empty object', () => {
        const err = Object.assign(new Error('Request failed with 401'), {
            status: 401,
            body: '',
            cause: new Response(null, { status: 503, statusText: 'Service Unavailable' }),
        });

        expect(JSON.parse(formatCliError(err)).cause).toEqual({ status: 503, statusText: 'Service Unavailable' });
    });

    test('a cause that cannot be serialized is described instead of breaking the report', () => {
        const cause: Record<string, unknown> = { reason: 'loop' };
        cause.self = cause;
        const err = Object.assign(new Error('Request failed with 401'), { status: 401, body: '', cause });

        expect(JSON.parse(formatCliError(err)).cause).toContain('reason');
    });
});

describe('formatCliError: a thrown fetch Response', () => {
    test('is one JSON object with the status line, not an empty body', () => {
        const res = new Response('nope', { status: 503, statusText: 'Service Unavailable' });

        expect(JSON.parse(formatCliError(res))).toEqual({ status: 503, statusText: 'Service Unavailable' });
    });

    test('keeps a hint as a field', () => {
        expect(JSON.parse(formatCliError(new Response(null, { status: 404 }), () => 'check the id')))
            .toEqual({ status: 404, hint: 'check the id' });
    });
});

describe('isApiError', () => {
    test('is true for what the generated client throws', () => {
        expect(isApiError({ status: 500, body: 'boom' })).toBe(true);
        expect(isApiError(Object.assign(new Error('Request failed with 401'), { status: 401, body: '' }))).toBe(true);
    });

    test('is false for everything else, including a fetch Response', () => {
        expect(isApiError(new Response('x', { status: 500 }))).toBe(false);
        expect(isApiError({ status: '500', body: 'x' })).toBe(false);
        expect(isApiError({ status: 500 })).toBe(false);
        expect(isApiError(new Error('x'))).toBe(false);
        expect(isApiError(null)).toBe(false);
        expect(isApiError('500')).toBe(false);
    });

    test('narrows the error an ErrorHint gets', () => {
        const hint = (error: unknown) => (isApiError(error) && error.status === 503 ? 'down for maintenance' : undefined);

        expect(hint({ status: 503, body: '' })).toBe('down for maintenance');
        expect(hint(new Error('x'))).toBeUndefined();
    });
});

describe('debugErrorsEnabled (APIJACK_DEBUG)', () => {
    test('is off when unset, empty, 0 or false', () => {
        expect(debugErrorsEnabled({})).toBe(false);

        for (const value of ['', '0', 'false', 'FALSE', ' 0 ']) {
            expect(debugErrorsEnabled({ APIJACK_DEBUG: value })).toBe(false);
        }
    });

    test('is on for 1, true and any other value', () => {
        for (const value of ['1', 'true', 'yes', 'anything']) {
            expect(debugErrorsEnabled({ APIJACK_DEBUG: value })).toBe(true);
        }
    });
});
