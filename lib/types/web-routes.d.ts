import type { IncomingMessage, ServerResponse } from 'node:http';
import type { HostConnectionService } from '@deepseek-ai/dsh-client-connection';
/** Public WebServer route surface used by the plugin. */
export interface WebRouteHost {
    register(route: {
        kind: 'exact' | 'prefix';
        path: string;
        handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
    }): () => void;
}
/**
 * Request admission offered by the Connection service.
 *
 * 0.2.2 exposed `requestRejection(req)`; 0.3.0 deletes it and keeps the
 * primitive it wrapped, `admit(req)`, which returns the admitted Peer or a
 * `rejection` status (0.3.0 adds 503 for a verifier that failed without a
 * decision). `admit` exists on both, and on 0.2.2 it was already the call that
 * ran underneath `requestRejection`, so one structural gate covers the whole
 * supported corridor instead of a per-version branch.
 */
export type BrowserRequestGate = Pick<HostConnectionService, 'admit'>;
/**
 * Admit one raw node:http request through Connection's source policy and
 * credential verifiers.
 *
 * The request facts are passed as a variable, not a literal: 0.2.2's
 * `ConnectionTrustRequest` declares only `headers`, and an object literal
 * would fail its excess-property check for `method`/`url`/`socket`.
 * @param gate - the live Connection service, or undefined while it is absent.
 * @param req - the raw WebServer request.
 * @returns the refusal status, or undefined when the request may proceed.
 */
export declare function requestRejectionStatus(gate: BrowserRequestGate | undefined, req: IncomingMessage): number | undefined;
export declare class RequestBodyError extends Error {
    readonly status: 400 | 413;
    constructor(message: string, status: 400 | 413);
}
/** Bound memory while draining oversized requests so the route can return 413. */
export declare function readJsonRequest(req: IncomingMessage, maxBytes?: number): Promise<Record<string, unknown>>;
/** Revalidate a current JSON representation across both identity and gzip delivery. */
export declare function writeJsonWithEtag(req: IncomingMessage, res: ServerResponse, body: string): void;
/** Raw WebServer routes do not inherit Connection's authentication fence. */
export declare function authenticatedWebRoutes(server: WebRouteHost, connection: () => BrowserRequestGate | undefined): WebRouteHost;
